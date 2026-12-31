import { existsSync } from "node:fs";
import { mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";

const REPO_ROOT = resolve(import.meta.dirname, "..");

interface Options {
	runtime: string;
	webRoot: string;
	keep: boolean;
}

interface RuntimeProcess {
	proc: ReturnType<typeof Bun.spawn>;
	stdin: {
		write(data: string): void;
		flush(): Promise<void>;
	};
	url: string;
	port: number;
	stderr(): string;
}

function parseOptions(): Options {
	const args = process.argv.slice(2);
	const runtimeDefault = join(
		REPO_ROOT,
		"apps/desktop/src-tauri/target/release",
		process.platform === "win32" ? "future-runtime.exe" : "future-runtime",
	);
	const webRootDefault = join(REPO_ROOT, "apps/desktop/src-tauri/target/release/static");
	let runtime = runtimeDefault;
	let webRoot = webRootDefault;
	let keep = false;
	for (let index = 0; index < args.length; index++) {
		const arg = args[index] ?? "";
		if (arg === "--keep") {
			keep = true;
		} else if (arg === "--runtime" || arg.startsWith("--runtime=")) {
			const value = arg.includes("=") ? arg.slice("--runtime=".length) : args[++index];
			if (!value) throw new Error("--runtime requires a path");
			runtime = resolve(value);
		} else if (arg === "--web-root" || arg.startsWith("--web-root=")) {
			const value = arg.includes("=") ? arg.slice("--web-root=".length) : args[++index];
			if (!value) throw new Error("--web-root requires a directory");
			webRoot = resolve(value);
		} else if (arg === "--help" || arg === "-h") {
			console.log(
				"Usage: bun scripts/desktop-runtime-e2e.ts [--runtime <future-runtime>] [--web-root <static dir>] [--keep]",
			);
			process.exit(0);
		} else {
			throw new Error(`Unknown argument: ${arg}`);
		}
	}
	return { runtime, webRoot, keep };
}

function assert(condition: unknown, message: string): asserts condition {
	if (!condition) throw new Error(message);
}

async function withTimeout<T>(
	promise: Promise<T>,
	milliseconds: number,
	message: string,
): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			promise,
			new Promise<never>((_, reject) => {
				timer = setTimeout(() => reject(new Error(message)), milliseconds);
			}),
		]);
	} finally {
		if (timer) clearTimeout(timer);
	}
}

async function startRuntime(
	runtimePath: string,
	webRoot: string,
	dataDir: string,
): Promise<RuntimeProcess> {
	const proc = Bun.spawn(
		[runtimePath, "--data-dir", dataDir, "--web-root", webRoot, "--port", "0"],
		{ stdin: "pipe", stdout: "pipe", stderr: "pipe" },
	);
	let stderrText = "";
	const stderrPump = (async () => {
		const reader = proc.stderr.getReader();
		const decoder = new TextDecoder();
		try {
			for (;;) {
				const { done, value } = await reader.read();
				if (done) break;
				stderrText += decoder.decode(value, { stream: true });
			}
		} catch {
			// Process teardown can close the pipe; the captured text is diagnostic only.
		}
	})();

	let stdoutBuffer = "";
	let settled = false;
	const ready = new Promise<{ url: string; port: number }>((resolveReady, rejectReady) => {
		const stdoutPump = (async () => {
			const reader = proc.stdout.getReader();
			const decoder = new TextDecoder();
			try {
				for (;;) {
					const { done, value } = await reader.read();
					if (done) {
						if (!settled) {
							settled = true;
							rejectReady(new Error("runtime stdout closed before ready"));
						}
						return;
					}
					stdoutBuffer += decoder.decode(value, { stream: true });
					for (
						let newline = stdoutBuffer.indexOf("\n");
						newline >= 0;
						newline = stdoutBuffer.indexOf("\n")
					) {
						const line = stdoutBuffer.slice(0, newline).trim();
						stdoutBuffer = stdoutBuffer.slice(newline + 1);
						if (!line || settled) continue;
						try {
							const parsed = JSON.parse(line) as {
								event?: unknown;
								url?: unknown;
								port?: unknown;
							};
							if (
								parsed.event === "ready" &&
								typeof parsed.url === "string" &&
								typeof parsed.port === "number"
							) {
								settled = true;
								resolveReady({ url: parsed.url, port: parsed.port });
							}
						} catch {
							// Ignore non-JSON stdout lines.
						}
					}
				}
			} catch (error) {
				if (!settled) {
					settled = true;
					rejectReady(error instanceof Error ? error : new Error(String(error)));
				}
			}
		})();
		void stdoutPump;
	});
	void stderrPump;

	const info = await withTimeout(
		Promise.race([
			ready,
			proc.exited.then((code) => {
				throw new Error(`runtime exited before ready (code ${code})\n${stderrText}`);
			}),
		]),
		20_000,
		`runtime did not print ready within 20s\n${stderrText}`,
	);
	const rawStdin = proc.stdin;
	if (!rawStdin || typeof rawStdin === "number")
		throw new Error("runtime stdin pipe is unavailable");
	const stdin = {
		write(data: string): void {
			rawStdin.write(data);
		},
		async flush(): Promise<void> {
			await rawStdin.flush();
		},
	};
	return {
		proc,
		stdin,
		url: info.url,
		port: info.port,
		stderr: () => stderrText,
	};
}

async function waitExit(runtime: RuntimeProcess, milliseconds: number): Promise<number> {
	const code = await withTimeout(
		runtime.proc.exited,
		milliseconds,
		`runtime did not exit within ${milliseconds}ms\n${runtime.stderr()}`,
	);
	return code;
}

async function killRuntime(runtime: RuntimeProcess | undefined): Promise<void> {
	if (!runtime || runtime.proc.exitCode !== null) return;
	runtime.proc.kill();
	await runtime.proc.exited.catch(() => {});
}

function isInsideTemp(path: string): boolean {
	const tempRoot = resolve(tmpdir());
	const rel = relative(tempRoot, resolve(path));
	return rel !== "" && !rel.startsWith("..") && !rel.startsWith("/") && !rel.startsWith("\\");
}

async function main(): Promise<void> {
	const options = parseOptions();
	assert(existsSync(options.runtime), `runtime executable not found: ${options.runtime}`);
	assert(
		existsSync(join(options.webRoot, "index.html")),
		`web root has no index.html: ${options.webRoot}`,
	);

	const root = await mkdtemp(join(tmpdir(), "future-desktop-e2e-"));
	const dataDir = join(root, "data");
	let runtime: RuntimeProcess | undefined;
	let failure: unknown;

	const step = async (name: string, run: () => Promise<void>): Promise<void> => {
		await run();
		console.log(`[PASS] ${name}`);
	};

	try {
		await step("compiled runtime ready, capability and demo session", async () => {
			runtime = await startRuntime(options.runtime, options.webRoot, dataDir);
			const capability = await fetch(`${runtime.url}/__local/capability`);
			assert(capability.status === 200, `capability status ${capability.status}`);
			const cap = (await capability.json()) as Record<string, unknown>;
			assert(
				cap.local === true && cap.desktop === true && cap.locked === true,
				"capability flags mismatch",
			);
		});
		assert(runtime, "runtime not started");
		const initial = runtime;
		let sessionId = "";
		await step("demo seed visible through API", async () => {
			const start = await fetch(`${initial.url}/__local/start`, {
				method: "POST",
				headers: { origin: initial.url, "content-type": "application/json" },
				body: "{}",
			});
			assert(start.status === 200, `start status ${start.status}`);
			const session = (await start.json()) as { id?: string; mode?: string; desktop?: boolean };
			assert(
				typeof session.id === "string" && session.mode === "demo" && session.desktop === true,
				"session mismatch",
			);
			sessionId = session.id;
			const members = await fetch(`${initial.url}/__instance/${sessionId}/api/members`).then(
				(res) => res.json() as Promise<unknown[]>,
			);
			assert(members.length === 4, `expected 4 demo members, got ${members.length}`);
		});

		let backupsDir = "";
		let backupDataDir = "";
		await step("/__local/info and daily automatic snapshot", async () => {
			const res = await fetch(`${initial.url}/__local/info`);
			assert(res.status === 200, `info status ${res.status}`);
			const info = (await res.json()) as {
				desktop?: boolean;
				version?: string;
				dataDir?: string;
				backupsDir?: string;
				backup?: { automaticSnapshots?: string[] };
			};
			assert(info.desktop === true, "info.desktop is not true");
			assert(typeof info.version === "string" && info.version.length > 0, "info.version missing");
			assert(info.backup?.automaticSnapshots?.length === 1, "expected one automatic snapshot");
			backupsDir = info.backupsDir ?? "";
			backupDataDir = info.dataDir ?? "";
			assert(
				backupsDir && dataDir && resolve(backupDataDir) === resolve(dataDir),
				"info paths mismatch",
			);
			const snapshot = join(backupsDir, info.backup.automaticSnapshots[0] ?? "");
			assert(
				(await stat(snapshot).catch(() => null))?.size ?? 0 > 0,
				"automatic snapshot missing or empty",
			);
		});

		let backupBytes: Uint8Array<ArrayBuffer> = new Uint8Array();
		let backupFilename = "";
		await step("/__local/backup returns a complete zip", async () => {
			const res = await fetch(`${initial.url}/__local/backup`, {
				headers: { origin: initial.url, referer: `${initial.url}/settings` },
			});
			assert(res.status === 200, `backup status ${res.status}`);
			assert(
				(res.headers.get("content-type") ?? "").includes("application/zip"),
				"backup content-type",
			);
			const disposition = res.headers.get("content-disposition") ?? "";
			assert(disposition.startsWith("attachment;"), `backup disposition: ${disposition}`);
			const filename = /filename="([^"]+)"/.exec(disposition)?.[1] ?? "";
			assert(
				/^Future-backup-\d{8}-\d{6}(?:_\d+)?\.zip$/.test(filename),
				`unexpected backup filename ${filename}`,
			);
			if (res.headers.get("x-future-backup")) {
				assert(res.headers.get("x-future-backup") === filename, "X-Future-Backup header mismatch");
			}
			backupFilename = filename;
			const buffer = new Uint8Array(await res.arrayBuffer());
			assert(buffer.byteLength > 0, "backup zip empty");
			const files = await new Bun.Archive(buffer).files();
			assert(files.has("manifest.json"), "manifest.json missing");
			assert(files.has("future.sqlite"), "future.sqlite missing");
			const manifestEntry = files.get("manifest.json");
			assert(manifestEntry, "manifest.json missing");
			const manifest = JSON.parse(await manifestEntry.text()) as Record<string, unknown>;
			assert(manifest.app === "future" && manifest.formatVersion === 1, "manifest mismatch");
			const sqliteEntry = files.get("future.sqlite");
			assert(sqliteEntry, "future.sqlite missing");
			const sqlite = new Uint8Array(await sqliteEntry.arrayBuffer());
			assert(sqlite.byteLength > 0, "sqlite snapshot empty");
			assert(
				new TextDecoder().decode(sqlite.subarray(0, 15)) === "SQLite format 3",
				"sqlite snapshot has wrong header",
			);
			const keys = [...files.keys()];
			for (const suffix of [".png", ".pdf"] as const) {
				const key = keys.find((name) => name.startsWith("attachments/") && name.endsWith(suffix));
				assert(key, `backup has no ${suffix} attachment`);
				const entry = files.get(key);
				assert(entry, `backup attachment missing: ${key}`);
				const entryBytes = await entry.arrayBuffer();
				assert(entryBytes.byteLength > 0, `backup attachment empty: ${key}`);
			}
			backupBytes = buffer;
		});

		await step("mutation before restore", async () => {
			const created = await fetch(`${initial.url}/__instance/${sessionId}/api/members`, {
				method: "POST",
				headers: { origin: initial.url, "content-type": "application/json" },
				body: JSON.stringify({
					name: "E2E Extra",
					relation: "Child",
					gender: "F",
					birthDate: "1990-01-01",
					hasSocialInsurance: false,
				}),
			});
			assert(created.status === 201, `create member status ${created.status}`);
			const members = await fetch(`${initial.url}/__instance/${sessionId}/api/members`).then(
				(res) => res.json() as Promise<unknown[]>,
			);
			assert(members.length === 5, `expected 5 members after mutation, got ${members.length}`);
		});

		await step("invalid restore is rejected without exiting", async () => {
			const rejected = await fetch(`${initial.url}/__local/restore`, {
				method: "POST",
				headers: { origin: initial.url, "content-type": "application/zip" },
				body: new Uint8Array([1, 2, 3, 4]),
			});
			assert(rejected.status === 400, `invalid restore status ${rejected.status}`);
			assert(initial.proc.exitCode === null, "runtime exited after rejected restore");
		});

		await step("cross-origin restore is rejected", async () => {
			const rejected = await fetch(`${initial.url}/__local/restore`, {
				method: "POST",
				headers: { origin: "http://evil.example", "content-type": "application/zip" },
				body: backupBytes,
			});
			assert(rejected.status === 403, `cross-origin restore status ${rejected.status}`);
			assert(initial.proc.exitCode === null, "runtime exited after cross-origin restore");
		});

		await step("valid restore returns 42 and exits with code 42", async () => {
			const response = await fetch(`${initial.url}/__local/restore`, {
				method: "POST",
				headers: { origin: initial.url, "content-type": "application/zip" },
				body: backupBytes,
			});
			assert(response.status === 200, `restore status ${response.status}`);
			const body = (await response.json()) as {
				ok?: boolean;
				restartRequired?: boolean;
				exitCode?: number;
			};
			assert(
				body.ok === true && body.restartRequired === true && body.exitCode === 42,
				"restore response mismatch",
			);
			const code = await waitExit(initial, 15_000);
			assert(code === 42, `expected runtime exit code 42, got ${code}\n${initial.stderr()}`);
			runtime = undefined;
		});

		await step("restart applies staged restore and preserves pre-restore data", async () => {
			runtime = await startRuntime(options.runtime, options.webRoot, dataDir);
			const start = await fetch(`${runtime.url}/__local/start`, {
				method: "POST",
				headers: { origin: runtime.url, "content-type": "application/json" },
				body: "{}",
			});
			assert(start.status === 200, `restart start status ${start.status}`);
			const session = (await start.json()) as { id: string };
			const members = (await fetch(`${runtime.url}/__instance/${session.id}/api/members`).then(
				(res) => res.json(),
			)) as Array<{ name: string }>;
			assert(members.length === 4, `expected 4 members after restore, got ${members.length}`);
			assert(
				!members.some((member) => member.name === "E2E Extra"),
				"pre-restore member survived restore",
			);
			const attachments = (await fetch(
				`${runtime.url}/__instance/${session.id}/api/policies/1/attachments`,
			).then((res) => res.json())) as unknown[];
			assert(
				attachments.length === 2,
				`expected 2 restored attachments, got ${attachments.length}`,
			);
			const entries = await readdir(backupsDir);
			assert(
				entries.some((name) => /^pre-restore-\d{8}-\d{6}(?:_\d+)?$/.test(name)),
				"pre-restore backup directory missing",
			);
			assert(
				!existsSync(join(backupDataDir, ".restore-staging")),
				"restore staging was not cleaned",
			);
			const info = (await fetch(`${runtime.url}/__local/info`).then((res) => res.json())) as {
				backup?: { automaticSnapshots?: string[] };
			};
			assert(
				info.backup?.automaticSnapshots?.length === 1,
				"automatic snapshot duplicated after restart",
			);
			assert(entries.includes(backupFilename), "manual backup disappeared after restore");
		});

		await step("graceful stdin shutdown exits 0", async () => {
			const running = runtime;
			assert(running, "runtime not started");
			running.stdin.write("shutdown\n");
			await running.stdin.flush();
			const code = await waitExit(running, 10_000);
			assert(code === 0, `expected graceful exit code 0, got ${code}\n${running.stderr()}`);
			runtime = undefined;
		});

		console.log(`Desktop runtime E2E passed: ${backupFilename}`);
	} catch (error) {
		failure = error;
	} finally {
		await killRuntime(runtime);
		if (options.keep) {
			console.log(`[keep] temp directory: ${root}`);
		} else if (isInsideTemp(root)) {
			await rm(root, { recursive: true, force: true }).catch(() => {});
		} else {
			console.error(`Refusing to delete temp directory outside ${tmpdir()}: ${root}`);
		}
	}
	if (failure) throw failure;
}

main().catch((error) => {
	console.error(
		`[FAIL] ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`,
	);
	process.exit(1);
});
