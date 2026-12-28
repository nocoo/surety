window.__suretyShowError = function (message) {
	var status = document.getElementById("status");
	var detail = document.getElementById("detail");
	document.body.classList.add("is-error");
	if (status) status.textContent = "无法启动 Surety";
	if (detail) {
		detail.textContent =
			String(message || "未知错误") +
			"\n\n请关闭窗口后重新打开 Surety；若问题持续，请检查日志文件。";
	}
};
