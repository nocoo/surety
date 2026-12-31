(function () {
	var busy = false;

	function byId(id) {
		return document.getElementById(id);
	}

	window.__futureShowError = function (message) {
		var status = byId("status");
		var detail = byId("detail");
		var setup = byId("setup");
		document.body.classList.remove("is-setup", "is-preparing");
		if (setup) setup.hidden = true;
		if (status) status.textContent = "无法启动 Future";
		if (detail) {
			detail.textContent =
				String(message || "未知错误") +
				"\n\n请关闭窗口后重新打开 Future；若问题持续，请检查日志文件。";
		}
		document.body.classList.add("is-error");
	};

	function setChoiceDisabled(disabled) {
		var blank = byId("setup-blank");
		var demo = byId("setup-demo");
		if (blank) blank.disabled = disabled;
		if (demo) demo.disabled = disabled;
	}

	function showSetupError(message) {
		var error = byId("setup-error");
		if (!error) return;
		error.textContent = message;
		error.hidden = false;
	}

	function showSetup() {
		var setup = byId("setup");
		if (setup) setup.hidden = false;
		document.body.classList.add("is-setup");
	}

	async function choose(seed) {
		if (busy) return;
		busy = true;
		setChoiceDisabled(true);
		var error = byId("setup-error");
		if (error) {
			error.hidden = true;
			error.textContent = "";
		}
		var setup = byId("setup");
		if (setup) setup.hidden = true;
		document.body.classList.remove("is-setup");
		document.body.classList.add("is-preparing");
		var status = byId("status");
		var detail = byId("detail");
		if (status) status.textContent = "正在准备…";
		if (detail) {
			detail.textContent = "正在初始化本地数据，可能需要几秒钟；所有数据只保存在这台电脑上。";
		}
		try {
			await window.__TAURI__.core.invoke("complete_setup", { seed: seed });
		} catch (reason) {
			busy = false;
			setChoiceDisabled(false);
			document.body.classList.remove("is-preparing");
			document.body.classList.add("is-setup");
			if (setup) setup.hidden = false;
			showSetupError(
				"无法完成初始化：" +
					String(reason && reason.message ? reason.message : reason || "未知错误"),
			);
		}
	}

	function wireChoice(id, seed) {
		var button = byId(id);
		if (button)
			button.addEventListener("click", function () {
				choose(seed);
			});
	}

	async function detectSetup() {
		var tauri = window.__TAURI__;
		if (!tauri || !tauri.core || typeof tauri.core.invoke !== "function") return;
		try {
			var state = await tauri.core.invoke("get_setup_state");
			if (state && state.needsSetup) showSetup();
		} catch (error) {
			console.error("[future] failed to query setup state", error);
		}
	}

	wireChoice("setup-blank", false);
	wireChoice("setup-demo", true);
	if (document.readyState === "loading") {
		document.addEventListener("DOMContentLoaded", detectSetup);
	} else {
		detectSetup();
	}
})();
