#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::fs::OpenOptions;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use tauri::menu::{CheckMenuItem, MenuBuilder, MenuItemBuilder};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Manager, RunEvent, Url, WebviewUrl, WebviewWindow, WebviewWindowBuilder};
use tauri_plugin_autostart::ManagerExt as AutostartManagerExt;
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind, MessageDialogResult};
use tauri_plugin_shell::process::{CommandChild, CommandEvent};
use tauri_plugin_shell::ShellExt;
use tauri_plugin_updater::{Update, UpdaterExt};

const READY_TIMEOUT: Duration = Duration::from_secs(20);
const SHUTDOWN_TIMEOUT: Duration = Duration::from_secs(3);
const RESTORE_RESTART_CODE: i32 = 42;
const MAX_RESTORE_RESTARTS: u32 = 3;
const LOG_MAX_BYTES: u64 = 5 * 1024 * 1024;
const ERROR_SCRIPT: &str = r#"(function () {
	var message = __MSG__;
	if (window.__futureShowError) {
		window.__futureShowError(message);
		return;
	}
	var old = document.getElementById("future-fatal-error");
	if (old) old.remove();
	var box = document.createElement("div");
	box.id = "future-fatal-error";
	box.style.cssText = "position:fixed;inset:0;z-index:2147483647;display:flex;align-items:center;justify-content:center;padding:32px;background:#f4f7f5;color:#1f2a24;font:15px/1.7 'Segoe UI','Microsoft YaHei',sans-serif;text-align:center;white-space:pre-wrap";
	box.textContent = "Future 遇到问题\n\n" + message + "\n\n请关闭窗口后重新打开 Future。";
	document.body.appendChild(box);
})();"#;
const RESTORE_SCRIPT: &str = r#"(function () {
	var old = document.getElementById("future-restore-overlay");
	if (old) old.remove();
	var box = document.createElement("div");
	box.id = "future-restore-overlay";
	box.style.cssText = "position:fixed;inset:0;z-index:2147483647;display:flex;align-items:center;justify-content:center;padding:32px;background:rgba(244,247,245,.96);color:#1f2a24;font:15px/1.7 'Segoe UI','Microsoft YaHei',sans-serif;text-align:center;";
	box.textContent = "正在恢复备份，请稍候…";
	document.body.appendChild(box);
})();"#;

#[derive(Clone)]
struct RuntimePaths {
	data_dir: PathBuf,
	web_root: PathBuf,
	seed_demo: bool,
}

struct RuntimeState {
	child: Mutex<Option<CommandChild>>,
	paths: Mutex<Option<RuntimePaths>>,
	ready: AtomicBool,
	terminated: AtomicBool,
	failed: AtomicBool,
	shutdown_started: AtomicBool,
	restart_count: AtomicU32,
	generation: AtomicU64,
	setup_required: AtomicBool,
	setup_started: AtomicBool,
	update_checking: AtomicBool,
	updating: AtomicBool,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct SetupState {
	needs_setup: bool,
}

fn log(handle: &AppHandle, message: &str) {
	let millis = SystemTime::now()
		.duration_since(UNIX_EPOCH)
		.map(|duration| duration.as_millis())
		.unwrap_or_default();
	let line = format!("unix_ms={millis} {message}");
	eprintln!("[future-desktop] {line}");
	if let Ok(dir) = handle.path().app_log_dir() {
		let _ = std::fs::create_dir_all(&dir);
		let path = dir.join("future-shell.log");
		if let Ok(mut file) = OpenOptions::new().create(true).append(true).open(path) {
			let _ = writeln!(file, "{line}");
		}
	}
}

fn rotate_log(handle: &AppHandle) {
	if let Ok(dir) = handle.path().app_log_dir() {
		let _ = std::fs::create_dir_all(&dir);
		let path = dir.join("future-shell.log");
		let too_large = std::fs::metadata(&path)
			.map(|metadata| metadata.len() > LOG_MAX_BYTES)
			.unwrap_or(false);
		if too_large {
			let _ = std::fs::rename(&path, dir.join("future-shell.log.1"));
		}
	}
}

fn show_error(handle: &AppHandle, message: &str) {
	let handle = handle.clone();
	let message = message.to_owned();
	std::thread::spawn(move || {
		// Give a just-created loading document and its deferred script time to exist.
		std::thread::sleep(Duration::from_millis(250));
		if let Some(window) = handle.get_webview_window("main") {
			let payload = serde_json::to_string(&message).unwrap_or_else(|_| "\"\"".to_owned());
			let script = ERROR_SCRIPT.replace("__MSG__", &payload);
			if let Err(error) = window.eval(script) {
				log(&handle, &format!("failed to display error in window: {error}"));
			}
		}
	});
}

fn fail_startup(handle: &AppHandle, message: &str) {
	let state = handle.state::<RuntimeState>();
	state.failed.store(true, Ordering::SeqCst);
	log(handle, &format!("startup failure: {message}"));
	show_error(handle, message);
}

fn resolve_web_root(app: &tauri::App) -> Result<PathBuf, String> {
	let mut candidates = Vec::new();
	if let Ok(resource_dir) = app.path().resource_dir() {
		candidates.push(resource_dir.join("static"));
	}
	candidates.push(PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../worker/static"));
	if let Ok(exe) = std::env::current_exe() {
		if let Some(dir) = exe.parent() {
			candidates.push(dir.join("static"));
			candidates.push(dir.join("resources").join("static"));
		}
	}
	for candidate in &candidates {
		if candidate.join("index.html").is_file() {
			return Ok(candidate.clone());
		}
	}
	Err(format!(
		"应用资源不完整，找不到前端页面。已检查: {}",
		candidates
			.iter()
			.map(|path| path.display().to_string())
			.collect::<Vec<_>>()
			.join(", ")
	))
}

fn env_data_dir(name: &str) -> Option<PathBuf> {
	std::env::var(name)
		.ok()
		.map(|value| value.trim().to_owned())
		.filter(|value| !value.is_empty())
		.map(PathBuf::from)
}

fn resolve_data_dir(app: &tauri::App) -> Result<PathBuf, String> {
	if let Some(dir) = env_data_dir("FUTURE_DESKTOP_DATA_DIR") {
		return Ok(dir);
	}
	if let Some(dir) = env_data_dir("SURETY_DESKTOP_DATA_DIR") {
		return Ok(dir);
	}
	app.path()
		.app_local_data_dir()
		.map(|dir| dir.join("data"))
		.map_err(|error| format!("cannot resolve app data directory: {error}"))
}

fn has_workspace_data(data_dir: &Path) -> bool {
	["future.sqlite", "surety.sqlite", "catalog.json", "setup.json"]
		.iter()
		.any(|name| data_dir.join(name).exists())
}

fn legacy_data_dir(app: &tauri::App) -> Option<PathBuf> {
	let local = app.path().local_data_dir().ok()?;
	let legacy = local.join("ai.hexly.surety").join("data");
	if legacy.is_dir() && has_workspace_data(&legacy) {
		Some(legacy)
	} else {
		None
	}
}

fn copy_dir_recursive(from: &Path, to: &Path) -> std::io::Result<()> {
	std::fs::create_dir_all(to)?;
	for entry in std::fs::read_dir(from)? {
		let entry = entry?;
		let source = entry.path();
		let target = to.join(entry.file_name());
		if entry.file_type()?.is_dir() {
			copy_dir_recursive(&source, &target)?;
		} else {
			std::fs::copy(&source, &target)?;
		}
	}
	Ok(())
}

/// Copies a pre-rename Surety data directory into the Future location on first
/// launch. The legacy directory is left untouched so the old app still works.
fn migrate_legacy_data_dir(app: &tauri::App, data_dir: &Path) -> Result<bool, String> {
	if has_workspace_data(data_dir) || data_dir.join(".migrated-from-surety").exists() {
		return Ok(false);
	}
	if env_data_dir("FUTURE_DESKTOP_DATA_DIR").is_some() || env_data_dir("SURETY_DESKTOP_DATA_DIR").is_some() {
		return Ok(false);
	}
	let Some(legacy) = legacy_data_dir(app) else {
		return Ok(false);
	};
	copy_dir_recursive(&legacy, data_dir).map_err(|error| {
		format!(
			"无法把旧版数据从 {} 迁移到 {}: {error}",
			legacy.display(),
			data_dir.display()
		)
	})?;
	let marker = data_dir.join(".migrated-from-surety");
	let _ = std::fs::write(
		&marker,
		format!(
			"migrated_from={}\nmigrated_at={}\n",
			legacy.display(),
			SystemTime::now()
				.duration_since(UNIX_EPOCH)
				.map(|duration| duration.as_millis())
				.unwrap_or_default()
		),
	);
	log(
		app.handle(),
		&format!(
			"migrated legacy data directory {} -> {}",
			legacy.display(),
			data_dir.display()
		),
	);
	Ok(true)
}

fn needs_onboarding(data_dir: &Path) -> bool {
	!has_workspace_data(data_dir)
}

fn setup_choice(data_dir: &Path) -> Option<String> {
	let text = std::fs::read_to_string(data_dir.join("setup.json")).ok()?;
	let value: serde_json::Value = serde_json::from_str(&text).ok()?;
	value
		.get("choice")
		.and_then(|choice| choice.as_str())
		.map(str::to_owned)
}

fn write_setup_marker(data_dir: &Path, seed: bool) -> Result<(), String> {
	std::fs::create_dir_all(data_dir)
		.map_err(|error| format!("cannot create data directory {}: {error}", data_dir.display()))?;
	let millis = SystemTime::now()
		.duration_since(UNIX_EPOCH)
		.map(|duration| duration.as_millis())
		.unwrap_or_default();
	let content = serde_json::json!({
		"version": 1,
		"choice": if seed { "demo" } else { "empty" },
		"completedAt": millis,
	});
	let temp = data_dir.join(format!(".setup-{}.tmp", std::process::id()));
	std::fs::write(&temp, content.to_string())
		.map_err(|error| format!("cannot write setup marker: {error}"))?;
	std::fs::rename(&temp, data_dir.join("setup.json")).map_err(|error| {
		let _ = std::fs::remove_file(&temp);
		format!("cannot write setup marker: {error}")
	})
}

#[tauri::command]
fn get_setup_state(state: tauri::State<RuntimeState>) -> SetupState {
	SetupState {
		needs_setup: state.setup_required.load(Ordering::SeqCst),
	}
}

#[tauri::command]
fn complete_setup(app: AppHandle, seed: bool) -> Result<(), String> {
	let state = app.state::<RuntimeState>();
	if !state.setup_required.load(Ordering::SeqCst) {
		return Ok(());
	}
	if state.setup_started.swap(true, Ordering::SeqCst) {
		return Err("正在准备，请稍候…".to_owned());
	}
	let Some(mut paths) = state.paths.lock().ok().and_then(|guard| guard.clone()) else {
		state.setup_started.store(false, Ordering::SeqCst);
		return Err("无法确定本地数据目录".to_owned());
	};
	if let Err(error) = write_setup_marker(&paths.data_dir, seed) {
		state.setup_started.store(false, Ordering::SeqCst);
		log(&app, &format!("setup marker failed: {error}"));
		return Err(error);
	}
	log(
		&app,
		&format!(
			"setup marker written choice={}",
			if seed { "demo" } else { "empty" }
		),
	);
	paths.seed_demo = seed;
	if let Ok(mut guard) = state.paths.lock() {
		*guard = Some(paths.clone());
	}
	match launch_runtime(&app, &paths) {
		Ok(()) => {
			state.setup_required.store(false, Ordering::SeqCst);
			Ok(())
		}
		Err(message) => {
			state.setup_started.store(false, Ordering::SeqCst);
			log(&app, &format!("setup launch failed: {message}"));
			Err(message)
		}
	}
}

fn parse_ready_url(line: &str) -> Option<String> {
	let value: serde_json::Value = serde_json::from_str(line).ok()?;
	if value.get("event").and_then(|event| event.as_str()) != Some("ready") {
		return None;
	}
	value
		.get("url")
		.and_then(|url| url.as_str())
		.map(str::to_owned)
}

fn is_loopback_url(url: &Url) -> bool {
	url.scheme() == "http"
		&& matches!(url.host_str(), Some("127.0.0.1") | Some("localhost"))
		&& url.port().is_some()
}

fn log_sidecar_line(handle: &AppHandle, stream: &str, bytes: &[u8]) {
	let text = String::from_utf8_lossy(bytes);
	for line in text.lines() {
		let line = line.trim();
		if !line.is_empty() {
			log(handle, &format!("runtime {stream}: {line}"));
		}
	}
}

fn stop_sidecar_blocking(handle: &AppHandle) {
	let state = handle.state::<RuntimeState>();
	let child = state.child.lock().ok().and_then(|mut guard| guard.take());
	let Some(mut child) = child else {
		state.terminated.store(true, Ordering::SeqCst);
		return;
	};
	if state.terminated.load(Ordering::SeqCst) {
		return;
	}
	if let Err(error) = child.write(b"shutdown\n") {
		log(handle, &format!("failed to request graceful shutdown: {error}"));
	}
	let deadline = Instant::now() + SHUTDOWN_TIMEOUT;
	while Instant::now() < deadline {
		if state.terminated.load(Ordering::SeqCst) {
			log(handle, "runtime exited gracefully");
			return;
		}
		std::thread::sleep(Duration::from_millis(25));
	}
	log(handle, "runtime did not exit in time; killing it");
	if let Err(error) = child.kill() {
		log(handle, &format!("failed to kill runtime: {error}"));
	}
	state.terminated.store(true, Ordering::SeqCst);
}

fn kill_sidecar_now(handle: &AppHandle) {
	let Some(state) = handle.try_state::<RuntimeState>() else {
		return;
	};
	let child = state.child.lock().ok().and_then(|mut guard| guard.take());
	let Some(child) = child else {
		return;
	};
	if state.terminated.load(Ordering::SeqCst) {
		return;
	}
	if let Err(error) = child.kill() {
		log(handle, &format!("failed to kill runtime during exit: {error}"));
	}
	state.terminated.store(true, Ordering::SeqCst);
}

fn focus_main_window(handle: &AppHandle) {
	if let Some(window) = handle.get_webview_window("main") {
		let _ = window.unminimize();
		let _ = window.show();
		let _ = window.set_focus();
	}
}

fn open_directory(handle: &AppHandle, logs: bool) {
	let directory = if logs {
		handle.path().app_log_dir()
	} else {
		handle
			.try_state::<RuntimeState>()
			.and_then(|state| state.paths.lock().ok().and_then(|guard| guard.clone()))
			.map(|paths| Ok(paths.data_dir))
			.unwrap_or_else(|| {
				handle.path().app_local_data_dir().map(|dir| dir.join("data"))
			})
	};
	let directory = match directory {
		Ok(directory) => directory,
		Err(error) => {
			log(handle, &format!("cannot resolve directory to open: {error}"));
			return;
		}
	};
	if let Err(error) = std::fs::create_dir_all(&directory) {
		log(
			handle,
			&format!("cannot create directory {}: {error}", directory.display()),
		);
		return;
	}
	let result = {
		#[cfg(target_os = "windows")]
		{
			Command::new("explorer.exe").arg(&directory).spawn()
		}
		#[cfg(target_os = "macos")]
		{
			Command::new("open").arg(&directory).spawn()
		}
		#[cfg(all(unix, not(target_os = "macos")))]
		{
			Command::new("xdg-open").arg(&directory).spawn()
		}
		#[cfg(not(any(target_os = "windows", target_os = "macos", unix)))]
		{
			Err(std::io::Error::new(
				std::io::ErrorKind::Unsupported,
				"opening directories is unsupported on this platform",
			))
		}
	};
	match result {
		Ok(_) => log(
			handle,
			&format!("opened directory {}", directory.display()),
		),
		Err(error) => log(
			handle,
			&format!("cannot open directory {}: {error}", directory.display()),
		),
	}
}

fn show_dialog(handle: &AppHandle, title: &str, message: &str, kind: MessageDialogKind) {
	handle
		.dialog()
		.message(message)
		.title(title)
		.kind(kind)
		.buttons(MessageDialogButtons::Ok)
		.show(|_| {});
}

async fn check_update(handle: &AppHandle) -> Result<Option<Update>, String> {
	let mut builder = handle.updater_builder();
	let endpoint_override = std::env::var("FUTURE_UPDATE_ENDPOINT")
		.ok()
		.filter(|value| !value.trim().is_empty())
		.or_else(|| std::env::var("SURETY_UPDATE_ENDPOINT").ok().filter(|value| !value.trim().is_empty()));
	if let Some(endpoint) = endpoint_override {
		let endpoint = endpoint.trim();
		if !endpoint.is_empty() {
			let url = Url::parse(endpoint).map_err(|error| format!("更新地址无效: {error}"))?;
			builder = builder
				.endpoints(vec![url])
				.map_err(|error| format!("更新地址无效: {error}"))?;
		}
	}
	let updater = builder
		.build()
		.map_err(|error| format!("无法初始化更新器: {error}"))?;
	updater
		.check()
		.await
		.map_err(|error| format!("{error}"))
}

fn install_update(handle: AppHandle, update: Update) {
	let task_handle = handle.clone();
	tauri::async_runtime::spawn(async move {
		let state = task_handle.state::<RuntimeState>();
		state.updating.store(true, Ordering::SeqCst);
		log(
			&task_handle,
			"stopping local runtime before installing update",
		);
		stop_sidecar_blocking(&task_handle);
		log(
			&task_handle,
			&format!("downloading and installing update v{}", update.version),
		);
		let mut downloaded: Option<Vec<u8>> = None;
		let mut last_error = String::new();
		for attempt in 1..=4 {
			log(
				&task_handle,
				&format!("update download attempt {attempt}/4 (v{})", update.version),
			);
			match update.download(|_chunk, _total| {}, || {}).await {
				Ok(bytes) => {
					downloaded = Some(bytes);
					break;
				}
				Err(error) => {
					last_error = format!("{error}");
					log(
						&task_handle,
						&format!("update download attempt {attempt}/4 failed: {last_error}"),
					);
					if attempt < 4 {
						std::thread::sleep(Duration::from_secs(attempt * 2));
					}
				}
			}
		}
		let result: Result<(), String> = match downloaded {
			Some(bytes) => update.install(bytes).map_err(|error| format!("{error}")),
			None => Err(last_error),
		};
		match result {
			Ok(()) => {
				log(
					&task_handle,
					"update installer launched; application is restarting",
				);
				#[cfg(not(target_os = "windows"))]
				{
					task_handle.restart();
				}
			}
			Err(error) => {
				state.updating.store(false, Ordering::SeqCst);
				log(&task_handle, &format!("update install failed: {error}"));
				let paths = state.paths.lock().ok().and_then(|guard| guard.clone());
				if let Some(paths) = paths {
					if let Err(message) = launch_runtime(&task_handle, &paths) {
						log(
							&task_handle,
							&format!("failed to restart runtime after update error: {message}"),
						);
					}
				}
				let message = if error.contains("error sending request")
					|| error.contains("error decoding response")
					|| error.contains("connection")
				{
					format!(
						"下载或安装更新失败：网络连接异常，无法从更新服务器下载安装包。\n请检查网络后重试。\n\n详细信息：{error}"
					)
				} else {
					format!("下载或安装更新失败：{error}")
				};
				show_dialog(
					&task_handle,
					"检查更新",
					&message,
					MessageDialogKind::Error,
				);
			}
		}
	});
}

fn check_for_updates(handle: AppHandle) {
	let state = handle.state::<RuntimeState>();
	if state.update_checking.swap(true, Ordering::SeqCst) {
		log(&handle, "update check already in progress");
		return;
	}
	log(&handle, "checking for updates");
	let task_handle = handle.clone();
	tauri::async_runtime::spawn(async move {
		let result = check_update(&task_handle).await;
		task_handle
			.state::<RuntimeState>()
			.update_checking
			.store(false, Ordering::SeqCst);
		match result {
			Ok(None) => {
				let current = task_handle.package_info().version.to_string();
				log(
					&task_handle,
					&format!("update check: already up to date (v{current})"),
				);
				show_dialog(
					&task_handle,
					"检查更新",
					&format!("当前已是最新版本（v{current}）。"),
					MessageDialogKind::Info,
				);
			}
			Ok(Some(update)) => {
				let current = update.current_version.clone();
				let next = update.version.clone();
				log(
					&task_handle,
					&format!("update available: v{next} (current v{current})"),
				);
				let dialog_handle = task_handle.clone();
				task_handle
					.dialog()
					.message(format!(
						"发现新版本 v{next}（当前 v{current}）。\n\n是否立即下载并安装？安装完成后应用将自动重启。"
					))
					.title("检查更新")
					.kind(MessageDialogKind::Info)
					.buttons(MessageDialogButtons::OkCancel)
					.show_with_result(move |result| match result {
						MessageDialogResult::Ok => {
							log(&dialog_handle, "update install confirmed");
							install_update(dialog_handle.clone(), update);
						}
						_ => log(&dialog_handle, "update install cancelled"),
					});
			}
			Err(error) => {
				log(&task_handle, &format!("update check failed: {error}"));
				show_dialog(
					&task_handle,
					"检查更新",
					&format!("检查更新失败：{error}"),
					MessageDialogKind::Error,
				);
			}
		}
	});
}

fn apply_autostart(handle: &AppHandle, target: bool) -> (Result<(), String>, bool) {
	let manager = handle.autolaunch();
	let result = if target {
		manager.enable()
	} else {
		manager.disable()
	};
	let actual = manager.is_enabled().unwrap_or(false);
	match &result {
		Ok(()) => log(
			handle,
			&format!("autostart requested={target}, now_enabled={actual}"),
		),
		Err(error) => log(
			handle,
			&format!(
				"autostart toggle failed (requested={target}, now_enabled={actual}): {error}"
			),
		),
	}
	(result.map_err(|error| error.to_string()), actual)
}

fn create_tray(app: &tauri::App) -> tauri::Result<()> {
	let show = MenuItemBuilder::with_id("tray-show", "显示 Future").build(app)?;
	let open_data = MenuItemBuilder::with_id("tray-open-data", "打开数据目录").build(app)?;
	let open_logs = MenuItemBuilder::with_id("tray-open-logs", "打开日志目录").build(app)?;
	let check_update_item = MenuItemBuilder::with_id("tray-check-update", "检查更新…").build(app)?;
	let autostart_enabled = app.autolaunch().is_enabled().unwrap_or(false);
	let autostart = CheckMenuItem::with_id(
		app,
		"tray-autostart",
		"开机自动启动",
		true,
		autostart_enabled,
		None::<&str>,
	)?;
	let quit = MenuItemBuilder::with_id("tray-quit", "退出 Future").build(app)?;
	let menu = MenuBuilder::new(app)
		.item(&show)
		.item(&open_data)
		.item(&open_logs)
		.item(&check_update_item)
		.item(&autostart)
		.separator()
		.item(&quit)
		.build()?;

	let autostart_item = autostart.clone();
	let mut tray = TrayIconBuilder::with_id("future-tray")
		.tooltip("Future — 家庭保障与资产台账")
		.menu(&menu)
		.show_menu_on_left_click(false)
		.on_menu_event(move |handle, event| match event.id().as_ref() {
			"tray-show" => {
				log(handle, "tray show requested");
				focus_main_window(handle);
			}
			"tray-open-data" => {
				log(handle, "tray open data directory requested");
				open_directory(handle, false);
			}
			"tray-open-logs" => {
				log(handle, "tray open log directory requested");
				open_directory(handle, true);
			}
			"tray-check-update" => {
				log(handle, "tray check update requested");
				check_for_updates(handle.clone());
			}
			"tray-autostart" => {
				let currently = handle.autolaunch().is_enabled().unwrap_or(false);
				let target = !currently;
				let (_, actual) = apply_autostart(handle, target);
				let _ = autostart_item.set_checked(actual);
			}
			"tray-quit" => {
				log(handle, "tray quit requested");
				handle.exit(0);
			}
			_ => {}
		})
		.on_tray_icon_event(|tray, event| {
			if let TrayIconEvent::Click {
				button: MouseButton::Left,
				button_state: MouseButtonState::Up,
				.. 
			} = event
			{
				let handle = tray.app_handle();
				log(handle, "tray icon clicked");
				focus_main_window(handle);
			}
		});
	if let Some(icon) = app.default_window_icon() {
		tray = tray.icon(icon.clone());
	}
	tray.build(app)?;
	Ok(())
}

fn create_main_window(app: &tauri::App) -> Result<WebviewWindow, tauri::Error> {
	WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
		.title("Future")
		.inner_size(1280.0, 800.0)
		.min_inner_size(960.0, 640.0)
		.center()
		.build()
}

fn show_restore_overlay(handle: &AppHandle) {
	if let Some(window) = handle.get_webview_window("main") {
		if let Err(error) = window.eval(RESTORE_SCRIPT) {
			log(
				handle,
				&format!("failed to display restore overlay: {error}"),
			);
		}
	}
}

fn launch_runtime(handle: &AppHandle, paths: &RuntimePaths) -> Result<(), String> {
	let mut args = vec![
		"--data-dir".to_owned(),
		paths.data_dir.to_string_lossy().into_owned(),
		"--web-root".to_owned(),
		paths.web_root.to_string_lossy().into_owned(),
		"--port".to_owned(),
		"0".to_owned(),
	];
	if !paths.seed_demo {
		args.push("--no-seed".to_owned());
	}
	let (mut rx, child) = handle
		.shell()
		.sidecar("future-runtime")
		.map_err(|error| format!("无法定位本地服务组件: {error}"))?
		.args(args)
		.spawn()
		.map_err(|error| format!("无法启动本地服务: {error}"))?;

	let state = handle.state::<RuntimeState>();
	let generation = state.generation.fetch_add(1, Ordering::SeqCst) + 1;
	state.ready.store(false, Ordering::SeqCst);
	state.terminated.store(false, Ordering::SeqCst);
	state.failed.store(false, Ordering::SeqCst);
	if let Ok(mut guard) = state.child.lock() {
		*guard = Some(child);
	}
	log(
		handle,
		&format!(
			"runtime spawned (generation={generation}, data_dir={}, web_root={}, seed_demo={})",
			paths.data_dir.display(),
			paths.web_root.display(),
			paths.seed_demo
		),
	);
	start_ready_timeout(handle, generation);

	let event_handle = handle.clone();
	tauri::async_runtime::spawn(async move {
		while let Some(event) = rx.recv().await {
			match event {
				CommandEvent::Stdout(bytes) => {
					log_sidecar_line(&event_handle, "stdout", &bytes);
					let state = event_handle.state::<RuntimeState>();
					if state.generation.load(Ordering::SeqCst) != generation
						|| state.failed.load(Ordering::SeqCst)
					{
						continue;
					}
					let text = String::from_utf8_lossy(&bytes);
					for line in text.lines() {
						let Some(url) = parse_ready_url(line.trim()) else {
							continue;
						};
						let parsed = match url.parse::<Url>() {
							Ok(parsed) if is_loopback_url(&parsed) => parsed,
							Ok(_) => {
								fail_startup(&event_handle, "本地服务返回了非回环地址，已拒绝加载。");
								continue;
							}
							Err(error) => {
								fail_startup(&event_handle, &format!("本地服务返回的地址无效: {error}"));
								continue;
							}
						};
						let Some(window) = event_handle.get_webview_window("main") else {
							continue;
						};
						match window.navigate(parsed) {
							Ok(()) => {
								state.ready.store(true, Ordering::SeqCst);
								state.restart_count.store(0, Ordering::SeqCst);
								log(&event_handle, &format!("application ready at {url}"));
							}
							Err(error) => {
								fail_startup(&event_handle, &format!("无法加载应用界面: {error}"));
							}
						}
					}
				}
				CommandEvent::Stderr(bytes) => log_sidecar_line(&event_handle, "stderr", &bytes),
				CommandEvent::Error(error) => {
					log(&event_handle, &format!("runtime stream error: {error}"));
				}
				CommandEvent::Terminated(payload) => {
					let state = event_handle.state::<RuntimeState>();
					if state.generation.load(Ordering::SeqCst) != generation {
						break;
					}
					state.terminated.store(true, Ordering::SeqCst);
					log(
						&event_handle,
						&format!(
							"runtime exited (code: {:?}, signal: {:?})",
							payload.code, payload.signal
						),
					);
					if state.shutdown_started.load(Ordering::SeqCst) {
						break;
					}
					if state.updating.load(Ordering::SeqCst) {
						log(&event_handle, "runtime stopped for update install");
						break;
					}
					if payload.code == Some(RESTORE_RESTART_CODE) {
						let attempt = state.restart_count.fetch_add(1, Ordering::SeqCst) + 1;
						if attempt > MAX_RESTORE_RESTARTS {
							state.failed.store(true, Ordering::SeqCst);
							log(
								&event_handle,
								&format!("restore restart limit exceeded (attempt {attempt})"),
							);
							show_error(
								&event_handle,
								"本地服务连续多次请求重启，已停止自动恢复。请检查日志并重新打开 Future。",
							);
							break;
						}
						log(
							&event_handle,
							&format!("runtime requested restart after restore (code 42, attempt {attempt})"),
						);
						if let Ok(mut guard) = state.child.lock() {
							let _ = guard.take();
						}
						show_restore_overlay(&event_handle);
						let paths = state.paths.lock().ok().and_then(|guard| guard.clone());
						match paths {
							Some(paths) => {
								if let Err(message) = launch_runtime(&event_handle, &paths) {
									fail_startup(
										&event_handle,
										&format!("恢复备份后重启本地服务失败: {message}"),
									);
								}
							}
							None => fail_startup(
								&event_handle,
								"恢复备份后无法确定本地数据目录，无法重启本地服务。",
							),
						}
						break;
					}
					let message = format!(
						"本地服务意外退出（code: {:?}, signal: {:?}）。",
						payload.code, payload.signal
					);
					state.failed.store(true, Ordering::SeqCst);
					show_error(&event_handle, &message);
					break;
				}
				_ => {}
			}
		}
	});
	Ok(())
}

fn start_ready_timeout(handle: &AppHandle, generation: u64) {
	let handle = handle.clone();
	std::thread::spawn(move || {
		std::thread::sleep(READY_TIMEOUT);
		let state = handle.state::<RuntimeState>();
		if state.generation.load(Ordering::SeqCst) != generation
			|| state.ready.load(Ordering::SeqCst)
			|| state.failed.load(Ordering::SeqCst)
			|| state.shutdown_started.load(Ordering::SeqCst)
			|| state.terminated.load(Ordering::SeqCst)
		{
			return;
		}
		state.failed.store(true, Ordering::SeqCst);
		log(&handle, "startup timed out waiting for runtime ready line");
		show_error(
			&handle,
			"启动超时：本地服务 20 秒内没有就绪。\n请关闭窗口后重新打开 Future；若问题持续，请检查日志文件。",
		);
	});
}

fn run() {
	let app = tauri::Builder::default()
		.plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
			log(app, "second instance launched; focusing the existing window");
			focus_main_window(app);
		}))
		.plugin(
			tauri_plugin_autostart::Builder::new()
				.app_name("Future")
				.build(),
		)
		.plugin(tauri_plugin_dialog::init())
		.plugin(tauri_plugin_updater::Builder::new().build())
		.plugin(tauri_plugin_shell::init())
		.invoke_handler(tauri::generate_handler![get_setup_state, complete_setup])
		.setup(|app| {
			rotate_log(app.handle());
			log(app.handle(), "starting Future desktop shell");

			let _window = create_main_window(app)?;
			let handle = app.handle().clone();

			app.manage(RuntimeState {
				child: Mutex::new(None),
				paths: Mutex::new(None),
				ready: AtomicBool::new(false),
				terminated: AtomicBool::new(false),
				failed: AtomicBool::new(false),
				shutdown_started: AtomicBool::new(false),
				restart_count: AtomicU32::new(0),
				generation: AtomicU64::new(0),
				setup_required: AtomicBool::new(false),
				setup_started: AtomicBool::new(false),
				update_checking: AtomicBool::new(false),
				updating: AtomicBool::new(false),
			});
			create_tray(app)?;

			let data_dir = resolve_data_dir(app)?;
			if let Err(error) = std::fs::create_dir_all(&data_dir) {
				fail_startup(
					&handle,
					&format!("无法创建本地数据目录 {}: {error}", data_dir.display()),
				);
				return Ok(());
			}
			match migrate_legacy_data_dir(app, &data_dir) {
				Ok(_) => {}
				Err(message) => {
					fail_startup(&handle, &message);
					return Ok(());
				}
			}

			let web_root = match resolve_web_root(app) {
				Ok(path) => path,
				Err(message) => {
					fail_startup(&handle, &message);
					return Ok(());
				}
			};

			let onboarding = needs_onboarding(&data_dir);
			let seed_demo = setup_choice(&data_dir).as_deref() != Some("empty");
			let paths = RuntimePaths {
				data_dir,
				web_root,
				seed_demo,
			};
			if let Some(state) = app.try_state::<RuntimeState>() {
				if let Ok(mut guard) = state.paths.lock() {
					*guard = Some(paths.clone());
				}
				state
					.setup_required
					.store(onboarding, Ordering::SeqCst);
			}
			if onboarding {
				log(
					&handle,
					&format!(
						"onboarding required (data_dir={})",
						paths.data_dir.display()
					),
				);
				return Ok(());
			}
			if let Err(message) = launch_runtime(&handle, &paths) {
				fail_startup(&handle, &message);
			}

			Ok(())
		})
		.build(tauri::generate_context!())
		.expect("error while building Future desktop shell");

	app.run(|app_handle, event| match event {
		RunEvent::ExitRequested { api, .. } => {
			let state = app_handle.state::<RuntimeState>();
			if state.terminated.load(Ordering::SeqCst) {
				return;
			}
			api.prevent_exit();
			if !state.shutdown_started.swap(true, Ordering::SeqCst) {
				let handle = app_handle.clone();
				std::thread::spawn(move || {
					stop_sidecar_blocking(&handle);
					handle.exit(0);
				});
			}
		}
		RunEvent::Exit => kill_sidecar_now(app_handle),
		_ => {}
	});
}

fn main() {
	run();
}
