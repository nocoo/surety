#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;

use tauri::{Manager, RunEvent, WebviewUrl, WebviewWindowBuilder};
use tauri_plugin_shell::process::{CommandChild, CommandEvent};
use tauri_plugin_shell::ShellExt;

struct SidecarProcess(Mutex<Option<CommandChild>>);

static SHUTTING_DOWN: AtomicBool = AtomicBool::new(false);

fn stop_sidecar(app: &tauri::AppHandle) {
	SHUTTING_DOWN.store(true, Ordering::SeqCst);
	if let Some(state) = app.try_state::<SidecarProcess>() {
		let child = state.0.lock().ok().and_then(|mut guard| guard.take());
		if let Some(child) = child {
			if let Err(error) = child.kill() {
				eprintln!("[surety-desktop] failed to stop runtime: {error}");
			}
		}
	}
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
		"web assets not found; looked in {}",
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

fn log_sidecar_line(prefix: &str, bytes: &[u8]) {
	let text = String::from_utf8_lossy(bytes);
	for line in text.lines() {
		let line = line.trim();
		if !line.is_empty() {
			eprintln!("[{prefix}] {line}");
		}
	}
}

fn run() {
	let app = tauri::Builder::default()
		.plugin(tauri_plugin_shell::init())
		.setup(|app| {
			let data_dir = app
				.path()
				.app_local_data_dir()
				.map_err(|error| format!("cannot resolve app data directory: {error}"))?
				.join("data");
			std::fs::create_dir_all(&data_dir)?;

			let web_root = resolve_web_root(app)?;

			let (mut rx, child) = app
				.shell()
				.sidecar("surety-runtime")
				.map_err(|error| format!("cannot resolve surety-runtime sidecar: {error}"))?
				.args([
					"--data-dir",
					&data_dir.to_string_lossy(),
					"--web-root",
					&web_root.to_string_lossy(),
					"--port",
					"0",
				])
				.spawn()
				.map_err(|error| format!("cannot start surety-runtime: {error}"))?;

			app.manage(SidecarProcess(Mutex::new(Some(child))));
			let handle = app.handle().clone();

			tauri::async_runtime::spawn(async move {
				let mut opened = false;
				while let Some(event) = rx.recv().await {
					match event {
						CommandEvent::Stdout(bytes) => {
							log_sidecar_line("surety-runtime", &bytes);
							if opened {
								continue;
							}
							let text = String::from_utf8_lossy(&bytes);
							for line in text.lines() {
								let Some(url) = parse_ready_url(line.trim()) else {
									continue;
								};
								let parsed = match url.parse() {
									Ok(parsed) => parsed,
									Err(error) => {
										eprintln!("[surety-desktop] invalid runtime url {url}: {error}");
										break;
									}
								};
								match WebviewWindowBuilder::new(
									&handle,
									"main",
									WebviewUrl::External(parsed),
								)
								.title("Surety")
								.inner_size(1280.0, 800.0)
								.min_inner_size(960.0, 640.0)
								.build()
								{
									Ok(_) => {
										opened = true;
										break;
									}
									Err(error) => {
										eprintln!("[surety-desktop] failed to open window: {error}");
										stop_sidecar(&handle);
										handle.exit(1);
										return;
									}
								}
							}
						}
						CommandEvent::Stderr(bytes) => log_sidecar_line("surety-runtime", &bytes),
						CommandEvent::Error(error) => {
							eprintln!("[surety-desktop] runtime stream error: {error}");
						}
						CommandEvent::Terminated(payload) => {
							eprintln!(
								"[surety-desktop] runtime exited (code: {:?}, signal: {:?})",
								payload.code, payload.signal
							);
							if !SHUTTING_DOWN.load(Ordering::SeqCst) {
								handle.exit(1);
							}
							break;
						}
						_ => {}
					}
				}
			});

			Ok(())
		})
		.build(tauri::generate_context!())
		.expect("error while building Surety desktop shell");

	app.run(|app_handle, event| match event {
		RunEvent::ExitRequested { .. } | RunEvent::Exit => stop_sidecar(app_handle),
		_ => {}
	});
}

fn main() {
	run();
}
