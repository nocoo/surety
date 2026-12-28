import { afterAll, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const MAIN = resolve(import.meta.dirname, "../src/main.ts");
let root = "";

afterAll(async () => {
	if (root) await rm(root, { recursive: true, force: true });
});

test("runtime prints ready, serves live, and shuts down cleanly from stdin", async () => {
	root = await mkdtemp(join(tmpdir(), "surety-desktop-lifecycle-"));
	const webRoot = join(root, "web");
	const dataDir = join(root, "data");
	await mkdir(webRoot, { recursive: true });
	await writeFile(join(webRoot, "index.html"), '<!doctype html><div id="root"></div>');

	const proc = Bun.spawn(
		[
			process.execPath,
			MAIN,
			"--data-dir",
			dataDir,
			"--web-root",
			webRoot,
			"--port",
			"0",
			"--no-seed",
		],
		{ stdin: "pipe", stdout: "pipe", stderr: "pipe" },
	);

	const reader = proc.stdout.getReader();
	const decoder = new TextDecoder();
	let output = "";
	let ready: { event: string; url: string; port: number } | undefined;
	while (!ready) {
		const { value, done } = await reader.read();
		if (done) break;
		output += decoder.decode(value, { stream: true });
		for (const line of output.split(/\r?\n/)) {
			if (!line.trim()) continue;
			const parsed = JSON.parse(line) as { event?: string; url?: string; port?: number };
			if (parsed.event === "ready" && parsed.url && parsed.port) {
				ready = { event: "ready", url: parsed.url, port: parsed.port };
				break;
			}
		}
	}
	expect(ready?.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);

	const live = await fetch(`${ready?.url}/api/live`);
	expect(live.status).toBe(200);
	const headers = live.headers;
	expect(headers.get("content-security-policy")).toContain("default-src 'self'");
	expect(headers.get("x-content-type-options")).toBe("nosniff");

	proc.stdin.write("shutdown\n");
	await proc.stdin.flush();
	const exitCode = await Promise.race([
		proc.exited,
		new Promise<number>((resolveExit) => setTimeout(() => resolveExit(-999), 5000)),
	]);
	expect(exitCode).toBe(0);

	const log = await Bun.file(join(dataDir, "logs", "runtime.log")).text();
	expect(log).toContain("stdin shutdown received, shutting down");
	expect(log).toContain("Stopped cleanly");

	const wal = await stat(join(dataDir, "surety.sqlite-wal")).catch(() => null);
	expect(wal === null ? 0 : wal.size).toBe(0);

	const stderr = await new Response(proc.stderr).text();
	expect(stderr).toContain("Ready on");
});
