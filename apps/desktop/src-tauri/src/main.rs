#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::fs::OpenOptions;
use std::io::Write;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use tauri::{AppHandle, Manager, RunEvent, Url, WebviewUrl, WebviewWindow, WebviewWindowBuilder};
use tauri_plugin_shell::process::{CommandChild, CommandEvent};
use tauri_plugin_shell::ShellExt;

const READY_TIMEOUT: Duration = Duration::from_secs(20);
const SHUTDOWN_TIMEOUT: Duration = Duration::from_secs(3);
const LOG_MAX_BYTES: u64 = 5 * 1024 * 1024;
const ERROR_SCRIPT: &str = r#"(function () {
	var message = __MSG__;
	if (window.__suretyShowError) {
		window.__suretyShowError(message);
		return;
	}
	var old = document.getElementById("surety-fatal-error");
	if (old) old.remove();
	var box = document.createElement("div");
	box.id = "surety-fatal-error";
	box.style.cssText = "position:fixed;inset:0;z-index:2147483647;display:flex;align-items:center;justify-content:center;padding:32px;background:#f4f7f5;color:#1f2a24;font:15px/1.7 'Segoe UI','Microsoft YaHei',sans-serif;text-align:center;white-space:pre-wrap";
	box.textContent = "Surety 遇到问题\n\n" + message + "\n\n请关闭窗口后重新打开 Surety。";
	document.body.appendChild(box);
})();"#;

struct RuntimeState {
	child: Mutex<Option<CommandChild>>,
	ready: AtomicBool,
	terminated: AtomicBool,
	failed: AtomicBool,
	shutdown_started: AtomicBool,
}

fn log(handle: &AppHandle, message: &str) {
	let millis = SystemTime::now()
		.duration_since(UNIX_EPOCH)
		.map(|duration| duration.as_millis())
		.unwrap_or_default();
	let line = format!("unix_ms={millis} {message}");
	eprintln!("[surety-desktop] {line}");
	if let Ok(dir) = handle.path().app_log_dir() {
		let _ = std::fs::create_dir_all(&dir);
		let path = dir.join("surety-shell.log");
		if let Ok(mut file) = OpenOptions::new().create(true).append(true).open(path) {
			let _ = writeln!(file, "{line}");
		}
	}
}

fn rotate_log(handle: &AppHandle) {
	if let Ok(dir) = handle.path().app_log_dir() {
		let _ = std::fs::create_dir_all(&dir);
		let path = dir.join("surety-shell.log");
		let too_large = std::fs::metadata(&path)
			.map(|metadata| metadata.len() > LOG_MAX_BYTES)
			.unwrap_or(false);
		if too_large {
			let _ = std::fs::rename(&path, dir.join("surety-shell.log.1"));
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

fn create_main_window(app: &tauri::App) -> Result<WebviewWindow, tauri::Error> {
	WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
		.title("Surety")
		.inner_size(1280.0, 800.0)
		.min_inner_size(960.0, 640.0)
		.center()
		.build()
}

fn spawn_runtime(
	app: &tauri::App,
	data_dir: &PathBuf,
	web_root: &PathBuf,
) -> Result<CommandChild, String> {
	let (mut rx, child) = app
		.shell()
		.sidecar("surety-runtime")
		.map_err(|error| format!("无法定位本地服务组件: {error}"))?
		.args([
			"--data-dir",
			&data_dir.to_string_lossy(),
			"--web-root",
			&web_root.to_string_lossy(),
			"--port",
			"0",
		])
		.spawn()
		.map_err(|error| format!("无法启动本地服务: {error}"))?;
	let handle = app.handle().clone();
	tauri::async_runtime::spawn(async move {
		while let Some(event) = rx.recv().await {
			match event {
				CommandEvent::Stdout(bytes) => {
					log_sidecar_line(&handle, "stdout", &bytes);
					if handle.state::<RuntimeState>().failed.load(Ordering::SeqCst) {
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
								fail_startup(&handle, "本地服务返回了非回环地址，已拒绝加载。");
								continue;
							}
							Err(error) => {
								fail_startup(&handle, &format!("本地服务返回的地址无效: {error}"));
								continue;
							}
						};
						let Some(window) = handle.get_webview_window("main") else {
							continue;
						};
						match window.navigate(parsed) {
							Ok(()) => {
								handle.state::<RuntimeState>().ready.store(true, Ordering::SeqCst);
								log(&handle, &format!("application ready at {url}"));
							}
							Err(error) => {
								fail_startup(&handle, &format!("无法加载应用界面: {error}"));
							}
						}
					}
				}
				CommandEvent::Stderr(bytes) => log_sidecar_line(&handle, "stderr", &bytes),
				CommandEvent::Error(error) => {
					log(&handle, &format!("runtime stream error: {error}"));
				}
				CommandEvent::Terminated(payload) => {
					let state = handle.state::<RuntimeState>();
					state.terminated.store(true, Ordering::SeqCst);
					log(
						&handle,
						&format!(
							"runtime exited (code: {:?}, signal: {:?})",
							payload.code, payload.signal
						),
					);
					if !state.shutdown_started.load(Ordering::SeqCst) {
						let message = format!(
							"本地服务意外退出（code: {:?}, signal: {:?}）。",
							payload.code, payload.signal
						);
						state.failed.store(true, Ordering::SeqCst);
						show_error(&handle, &message);
					}
					break;
				}
				_ => {}
			}
		}
	});
	Ok(child)
}

fn start_ready_timeout(handle: &AppHandle) {
	let handle = handle.clone();
	std::thread::spawn(move || {
		std::thread::sleep(READY_TIMEOUT);
		let state = handle.state::<RuntimeState>();
		if state.ready.load(Ordering::SeqCst)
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
			"启动超时：本地服务 20 秒内没有就绪。\n请关闭窗口后重新打开 Surety；若问题持续，请检查日志文件。",
		);
	});
}

fn run() {
	let app = tauri::Builder::default()
		.plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
			log(app, "second instance launched; focusing the existing window");
			focus_main_window(app);
		}))
		.plugin(tauri_plugin_shell::init())
		.setup(|app| {
			rotate_log(app.handle());
			log(app.handle(), "starting Surety desktop shell");

			let _window = create_main_window(app)?;
			let handle = app.handle().clone();

			app.manage(RuntimeState {
				child: Mutex::new(None),
				ready: AtomicBool::new(false),
				terminated: AtomicBool::new(false),
				failed: AtomicBool::new(false),
				shutdown_started: AtomicBool::new(false),
			});

			let data_dir = app
				.path()
				.app_local_data_dir()
				.map_err(|error| format!("cannot resolve app data directory: {error}"))?
				.join("data");
			if let Err(error) = std::fs::create_dir_all(&data_dir) {
				fail_startup(
					&handle,
					&format!("无法创建本地数据目录 {}: {error}", data_dir.display()),
				);
				start_ready_timeout(&handle);
				return Ok(());
			}

			let web_root = match resolve_web_root(app) {
				Ok(path) => path,
				Err(message) => {
					fail_startup(&handle, &message);
					start_ready_timeout(&handle);
					return Ok(());
				}
			};

			match spawn_runtime(app, &data_dir, &web_root) {
				Ok(child) => {
					if let Some(state) = app.try_state::<RuntimeState>() {
						if let Ok(mut guard) = state.child.lock() {
							*guard = Some(child);
						}
					}
					log(
						&handle,
						&format!(
							"runtime spawned (data_dir={}, web_root={})",
							data_dir.display(),
							web_root.display()
						),
					);
					start_ready_timeout(&handle);
				}
				Err(message) => {
					fail_startup(&handle, &message);
					start_ready_timeout(&handle);
				}
			}

			Ok(())
		})
		.build(tauri::generate_context!())
		.expect("error while building Surety desktop shell");

	app.run(|app_handle, event| match event {
		RunEvent::ExitRequested { api, code, .. } => {
			if code.is_none() {
				let state = app_handle.state::<RuntimeState>();
				if !state.terminated.load(Ordering::SeqCst) {
					api.prevent_exit();
					if !state.shutdown_started.swap(true, Ordering::SeqCst) {
						let handle = app_handle.clone();
						std::thread::spawn(move || {
							stop_sidecar_blocking(&handle);
							handle.exit(0);
						});
					}
				}
			} else {
				kill_sidecar_now(app_handle);
			}
		}
		RunEvent::Exit => kill_sidecar_now(app_handle),
		_ => {}
	});
}

fn main() {
	run();
}
