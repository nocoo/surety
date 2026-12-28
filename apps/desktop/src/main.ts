import { homedir } from "node:os";
import { join, resolve } from "node:path";

import { startDesktopRuntime } from "./server";

function defaultDataDir(): string {
	if (process.platform === "win32")
		return join(process.env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local"), "Surety", "data");
	if (process.platform === "darwin")
		return join(homedir(), "Library", "Application Support", "Surety", "data");
	return join(process.env.XDG_DATA_HOME ?? join(homedir(), ".local", "share"), "surety", "data");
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
		"Usage: surety-runtime [options]",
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
	optionValue(args, "--data-dir") ?? process.env.SURETY_DESKTOP_DATA_DIR ?? defaultDataDir();
const webRoot =
	optionValue(args, "--web-root") ??
	process.env.SURETY_DESKTOP_WEB_ROOT ??
	resolve(import.meta.dirname, "../../worker/static");
const rawPort = optionValue(args, "--port") ?? process.env.SURETY_DESKTOP_PORT ?? "0";
const port = Number(rawPort);
if (!Number.isInteger(port) || port < 0 || port > 65535) {
	console.error(`[surety-runtime] Invalid port: ${rawPort}`);
	process.exit(2);
}

const runtime = await startDesktopRuntime({
	dataDir,
	webRoot,
	port,
	seed: !args.includes("--no-seed"),
});

let stopping = false;
async function shutdown(signal: string): Promise<void> {
	if (stopping) return;
	stopping = true;
	console.error(`[surety-runtime] ${signal} received, shutting down`);
	try {
		await runtime.close();
	} finally {
		process.exit(0);
	}
}
process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGHUP", () => void shutdown("SIGHUP"));

console.log(
	JSON.stringify({
		event: "ready",
		url: runtime.url,
		port: runtime.port,
		version: "2.3.18",
	}),
);
