import { appendFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

import { startDesktopRuntime } from "./server";
import { DESKTOP_VERSION } from "./version";

function defaultDataDir(): string {
	if (process.platform === "win32")
		return join(process.env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local"), "Future", "data");
	if (process.platform === "darwin")
		return join(homedir(), "Library", "Application Support", "Future", "data");
	return join(process.env.XDG_DATA_HOME ?? join(homedir(), ".local", "share"), "future", "data");
}

function optionValue(args: string[], name: string): string | undefined {
	const prefix = `${name}=`;
	for (let index = 0; index < args.length; index++) {
		const arg = args[index];
		if (arg === undefined) continue;
		if (arg === name) return args[index + 1];
		if (arg.startsWith(prefix)) return arg.slice(prefix.length);
	}
	return undefined;
}

function usage(): string {
	return [
		"Usage: future-runtime [options]",
		"",
		"  --data-dir <dir>   Directory for the SQLite database and attachments",
		"  --web-root <dir>   Built SPA directory (contains index.html)",
		"  --port <number>    Loopback port; 0 selects a free port (default 0)",
		"  --no-seed          Do not seed the synthetic demo catalog on a fresh database",
		"  --help             Show this help",
	].join("\n");
}

const args = process.argv.slice(2);
if (args.includes("--help") || args.includes("-h")) {
	console.log(usage());
	process.exit(0);
}

const dataDir =
	optionValue(args, "--data-dir") ??
	process.env.FUTURE_DESKTOP_DATA_DIR ??
	process.env.SURETY_DESKTOP_DATA_DIR ??
	defaultDataDir();
const webRoot =
	optionValue(args, "--web-root") ??
	process.env.FUTURE_DESKTOP_WEB_ROOT ??
	process.env.SURETY_DESKTOP_WEB_ROOT ??
	resolve(import.meta.dirname, "../../worker/static");
const rawPort =
	optionValue(args, "--port") ??
	process.env.FUTURE_DESKTOP_PORT ??
	process.env.SURETY_DESKTOP_PORT ??
	"0";
const port = Number(rawPort);
const logPath = join(dataDir, "logs", "runtime.log");
function log(message: string): void {
	const line = `${new Date().toISOString()} ${message}\n`;
	console.error(`[future-runtime] ${message}`);
	try {
		mkdirSync(join(dataDir, "logs"), { recursive: true });
		appendFileSync(logPath, line);
	} catch {
		// File logging is best-effort; stderr remains available.
	}
}
if (!Number.isInteger(port) || port < 0 || port > 65535) {
	log(`Invalid port: ${rawPort}`);
	process.exit(2);
}

let runtime: Awaited<ReturnType<typeof startDesktopRuntime>>;
try {
	runtime = await startDesktopRuntime({
		dataDir,
		webRoot,
		port,
		seed: !args.includes("--no-seed"),
		onRestartRequested: (code) => {
			void shutdown("restore requested", code);
		},
	});
} catch (error) {
	log(`Startup failed: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
	process.exit(1);
}

let stopping = false;
async function shutdown(reason: string, exitCode = 0): Promise<void> {
	if (stopping) return;
	stopping = true;
	log(`${reason} received, shutting down (exit=${exitCode})`);
	try {
		await runtime.close();
		log("Stopped cleanly");
	} finally {
		process.exit(exitCode);
	}
}
process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGHUP", () => void shutdown("SIGHUP"));

let inputBuffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
	inputBuffer += chunk;
	for (let newline = inputBuffer.indexOf("\n"); newline >= 0; newline = inputBuffer.indexOf("\n")) {
		const line = inputBuffer.slice(0, newline).trim();
		inputBuffer = inputBuffer.slice(newline + 1);
		if (line === "shutdown") void shutdown("stdin shutdown");
	}
});
process.stdin.on("end", () => {
	if (inputBuffer.trim() === "shutdown") void shutdown("stdin shutdown");
});
process.stdin.on("error", () => {});

log(`Ready on ${runtime.url} (version ${DESKTOP_VERSION}, data ${runtime.dataDir})`);
console.log(
	JSON.stringify({
		event: "ready",
		url: runtime.url,
		port: runtime.port,
		version: DESKTOP_VERSION,
	}),
);
