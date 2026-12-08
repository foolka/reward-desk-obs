let steamView = "pending", steamPage = 0, steamFingerprint = "", steamBusy = false;
let steamDraftWrites = Promise.resolve(), steamDraftError = null, steamDirty = false;
const steamStates = { pending: "Ожидает росписи", settling: "Подтверждение Twitch", done: "Расписался", refunded: "Баллы возвращены" };

// Repaint rows only when their data changes, preserving focus during live updates.
function renderSteam() {
	if (!state?.steam) return;
	const value = state.steam, config = value.config;
	$("#steam-count").textContent = value.pending;
	const availability = value.availability;
	$("#steam-reward-status").textContent = tr(!config.remoteId ? "Награда ещё не создана" :
		!value.canManage ? "Награда другого аккаунта Twitch" : config.sync === "pending" ? "Настройки ожидают синхронизации" :
		availability?.paused ? "Награда на паузе" : availability?.enabled === false ? "Награда выключена" : "Награда подключена");
	$("#steam-error").textContent = tr(value.status || "");
	$("#steam-error").hidden = !value.status;
	$("#steam-clear-demo").hidden = !value.requests.some(row => row.demo);
	$("#steam-refresh").disabled = steamBusy || !state.auth.user || state.test;
	$("#steam-settings").disabled = steamBusy;
	const term = $("#steam-search").value.trim().toLowerCase();
	const rows = value.requests.filter(row =>
		(["pending", "settling"].includes(row.state) === (steamView === "pending")) &&
		(!term || `${row.user} ${row.url} ${row.input}`.toLowerCase().includes(term)));
	if (steamView === "history") rows.reverse();
	steamPage = Math.min(steamPage, Math.max(0, Math.ceil(rows.length / 50) - 1));
	const visible = rows.slice(steamPage * 50, (steamPage + 1) * 50);
	const fingerprint = JSON.stringify([visible, steamView, steamBusy, state.auth.user?.id, state.authClientId, RewardI18n.locale]);
	if (fingerprint !== steamFingerprint) {
		steamFingerprint = fingerprint;
		$("#steam-list").innerHTML = visible.map(row => {
			const canManage = row.demo || (row.account === state.auth.user?.id && row.clientId === state.authClientId);
			const pending = row.state === "pending";
			return `
				<li class="b-steam__item" data-steam-id="${esc(row.id)}">
					<div class="b-steam__identity">
						<strong class="b-steam__user">${esc(row.user)}</strong>
						<span class="b-steam__muted">${esc(new Date(row.createdAt).toLocaleString(RewardI18n.locale))}</span>
						${row.demo ? `<span class="b-steam__tag">${esc(tr("Тест"))}</span>` : ""}
					</div>
					<div class="b-steam__profile">
						<div class="b-steam__url">${esc(row.url || row.input || tr("Ссылка не указана"))}</div>
						<div class="b-steam__muted">${esc(tr(pending && !row.url ? "Без ссылки на профиль" : steamStates[row.state]))}</div>
						${!canManage && pending ? `<div class="b-steam__warning">${esc(tr("Войдите в аккаунт владельца награды"))}</div>` : ""}
					</div>
					<div class="b-steam__actions">
						<button data-steam-action="open" title="${esc(tr("Открыть профиль"))}" aria-label="${esc(tr("Открыть профиль"))}" ${!row.url || steamBusy ? "disabled" : ""}>${icon("external-link")}</button>
						${pending ? `
							<button data-steam-action="edit" title="${esc(tr("Исправить ссылку"))}" aria-label="${esc(tr("Исправить ссылку"))}" ${!canManage || steamBusy ? "disabled" : ""}>${icon("pencil")}</button>
							<button data-steam-action="complete" class="primary" ${!canManage || steamBusy ? "disabled" : ""}>${icon("check")}${esc(tr("Расписался"))}</button>
							<button data-steam-action="refund" class="danger" title="${esc(tr(row.demo ? "Отменить тестовый запрос" : "Отменить и вернуть баллы"))}" aria-label="${esc(tr("Отменить и вернуть баллы"))}" ${!canManage || steamBusy || (!row.demo && !row.refundable) ? "disabled" : ""}>${icon("undo-2")}</button>
						` : ""}
					</div>
				</li>`;
		}).join("");
		icons();
	}
	$("#steam-empty").hidden = rows.length > 0;
	$("#steam-page").textContent = rows.length ? `${steamPage + 1} / ${Math.ceil(rows.length / 50)} · ${rows.length}` : "0";
	$("#steam-prev").disabled = steamPage === 0;
	$("#steam-next").disabled = (steamPage + 1) * 50 >= rows.length;
	$$("[data-steam-view]").forEach(button => button.setAttribute("aria-selected", String(button.dataset.steamView === steamView)));
}

// Serialize local actions so two clicks cannot complete and refund the same request.
async function steamAction(action) {
	if (steamBusy) return;
	steamBusy = true;
	renderSteam();
	try { return await action(); }
	finally { steamBusy = false; renderSteam(); }
}

// Keep settings in a draft until an explicit save or Twitch publication.
function steamFormValue() {
	return Object.fromEntries([...$("#steam-form").querySelectorAll("[data-steam-field]")]
		.map(input => [input.dataset.steamField, input.type === "checkbox" ? input.checked : input.value]));
}

function stashSteamDraft(value) {
	steamDraftWrites = steamDraftWrites.then(() => desk.command("steam-draft", value))
		.then(() => { steamDraftError = null; }, error => { steamDraftError = error; toast(error.message); });
	return steamDraftWrites;
}

function openSteamSettings() {
	const config = state.steam.config;
	const draft = state.steam.draft || config;
	const numberField = (name, label, min, max) => `
		<label class="b-steam__field">${esc(tr(label))}
			<input data-steam-field="${name}" type="number" min="${min}" max="${max}" step="1" required value="${esc(draft[name])}">
		</label>`;
	$("#steam-form-fields").innerHTML = `
		<label class="b-steam__field b-steam__field--wide">${esc(tr("Название награды"))}
			<input data-steam-field="title" maxlength="45" required value="${esc(draft.title)}">
		</label>
		${numberField("cost", "Стоимость в баллах", 1, 1000000000)}
		<label class="b-steam__field">${esc(tr("Цвет награды"))}
			<input data-steam-field="background" type="color" value="${esc(draft.background)}">
		</label>
		<label class="b-steam__field b-steam__field--wide">${esc(tr("Описание награды"))}
			<textarea data-steam-field="prompt" maxlength="200" rows="4">${esc(draft.prompt)}</textarea>
		</label>
		${numberField("streamLimit", "Лимит за эфир · 0 без лимита", 0, 1000000000)}
		${numberField("userLimit", "Лимит на зрителя · 0 без лимита", 0, 1000000000)}
		${numberField("cooldown", "Перезарядка, сек. · 0 без паузы", 0, 604800)}
		<div class="b-steam__switches">
			<label class="check"><input data-steam-field="enabled" type="checkbox" ${draft.enabled ? "checked" : ""}>${esc(tr("Награда включена"))}</label>
			<label class="check"><input data-steam-field="paused" type="checkbox" ${draft.paused ? "checked" : ""}>${esc(tr("Приостановить приём"))}</label>
		</div>`;
	steamDirty = !!state.steam.draft;
	$("#steam-form-error").textContent = "";
	$("#steam-form-fields").disabled = !state.steam.canManage || config.sync === "creating";
	$("#steam-save").disabled = !state.steam.canManage || config.sync === "creating";
	$("#steam-publish").disabled = !state.steam.canManage || !state.auth.user || state.test;
	$("#steam-publish-label").textContent = tr(config.remoteId ? "Синхронизировать" : "Создать в Twitch");
	$("#steam-settings-dialog").showModal();
	icons();
}

async function closeSteamSettings() {
	if (steamBusy) return;
	if (steamDirty && !(await confirmAction(tr("Закрыть без сохранения? Черновик останется в приложении.")))) return;
	$("#steam-settings-dialog").close();
}

async function saveSteamSettings(publish) {
	if (!$("#steam-form").reportValidity()) return;
	await steamAction(async () => {
		$("#steam-form-error").textContent = "";
		$("#steam-save").disabled = true;
		$("#steam-publish").disabled = true;
		try {
			await steamDraftWrites;
			if (state.steam.config.sync !== "creating") await command("steam-save", steamFormValue());
			if (publish) await command("steam-publish");
			steamDirty = false;
			$("#steam-settings-dialog").close();
		} catch (error) {
			$("#steam-form-error").textContent = error.message.replace(/^Error invoking remote method 'command': Error: /, "");
			$("#steam-form-error").scrollIntoView({ block: "nearest" });
		} finally {
			$("#steam-save").disabled = state.steam.config.sync === "creating";
			$("#steam-publish").disabled = !state.auth.user || state.test;
		}
	});
}

document.body.insertAdjacentHTML("beforeend", `
	<dialog id="steam-settings-dialog" class="b-steam__dialog" aria-labelledby="steam-settings-title">
		<div class="b-steam__heading">
			<h2 id="steam-settings-title" class="b-steam__title">${esc(tr("Награда для росписей"))}</h2>
			<button id="steam-settings-close" title="${esc(tr("Закрыть"))}">${icon("x")}</button>
		</div>
		<form id="steam-form">
			<fieldset id="steam-form-fields" class="b-steam__fields"></fieldset>
			<div id="steam-form-error" class="b-steam__warning" role="alert"></div>
			<div class="b-steam__footer">
				<button id="steam-save" type="submit" class="primary">${icon("save")}${esc(tr("Сохранить"))}</button>
				<button id="steam-publish" type="button">${icon("cloud-upload")}<span id="steam-publish-label"></span></button>
			</div>
		</form>
	</dialog>
	<dialog id="steam-url-dialog" class="b-steam__dialog" aria-labelledby="steam-url-title">
		<h2 id="steam-url-title" class="b-steam__title">${esc(tr("Исправить ссылку"))}</h2>
		<form id="steam-url-form">
			<label class="b-steam__field">${esc(tr("Профиль Steam"))}
				<input id="steam-url-input" type="text" maxlength="500" required placeholder="https://steamcommunity.com/id/...">
			</label>
			<div id="steam-url-error" class="b-steam__warning" role="alert"></div>
			<div class="b-steam__footer">
				<button id="steam-url-cancel" type="button">${esc(tr("Отмена"))}</button>
				<button type="submit" class="primary">${icon("save")}${esc(tr("Сохранить"))}</button>
			</div>
		</form>
	</dialog>`);

$("#steam-form").addEventListener("input", () => { steamDirty = true; void stashSteamDraft(steamFormValue()); });
$("#steam-form").addEventListener("submit", event => { event.preventDefault(); void saveSteamSettings(false); });
act($("#steam-publish"), () => saveSteamSettings(true));
act($("#steam-settings"), openSteamSettings);
act($("#steam-settings-close"), closeSteamSettings);
$("#steam-settings-dialog").addEventListener("cancel", event => { event.preventDefault(); void closeSteamSettings(); });
$("#steam-search").addEventListener("input", () => { steamPage = 0; renderSteam(); });
for (const button of $$("[data-steam-view]")) act(button, () => { steamView = button.dataset.steamView; steamPage = 0; renderSteam(); });
act($("#steam-prev"), () => { steamPage--; renderSteam(); });
act($("#steam-next"), () => { steamPage++; renderSteam(); });
act($("#steam-demo"), () => steamAction(() => command("steam-demo")));
act($("#steam-clear-demo"), () => steamAction(() => command("steam-clear-demo")));
act($("#steam-refresh"), () => steamAction(() => command("steam-refresh")));
$("#steam-list").addEventListener("click", event => {
	const button = event.target.closest("[data-steam-action]");
	if (!button || button.disabled) return;
	const id = button.closest("[data-steam-id]").dataset.steamId;
	const action = button.dataset.steamAction;
	if (action === "edit") {
		const row = state.steam.requests.find(item => item.id === id);
		$("#steam-url-form").dataset.id = id;
		$("#steam-url-input").value = row.url || row.input;
		$("#steam-url-error").textContent = "";
		$("#steam-url-dialog").showModal();
		return;
	}
	void steamAction(async () => {
		if (action !== "open" && !(await confirmAction(tr(action === "complete"
			? "Роспись оставлена? Пометить запрос выполненным и списать баллы?"
			: "Отменить запрос и вернуть баллы зрителю?")))) return;
		await command("steam-" + action, id);
	}).catch(() => {});
});
act($("#steam-url-cancel"), () => $("#steam-url-dialog").close());
$("#steam-url-form").addEventListener("submit", event => {
	event.preventDefault();
	void steamAction(async () => {
		try {
			await command("steam-url", { id: event.target.dataset.id, url: $("#steam-url-input").value });
			$("#steam-url-dialog").close();
		} catch (error) { $("#steam-url-error").textContent = error.message; }
	});
});
const prepareSteamExit = window.prepareExit;
window.prepareExit = async () => {
	await steamDraftWrites;
	if (steamDraftError) throw steamDraftError;
	return prepareSteamExit();
};
