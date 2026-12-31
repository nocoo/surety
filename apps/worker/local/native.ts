import { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { resolve, sep } from "node:path";

import { exportJWK, generateKeyPair, SignJWT } from "jose";

import { WORKER_COMPATIBILITY_DATE, WORKER_COMPATIBILITY_FLAGS } from "../cloudflare.config";

export const ROOT = resolve(import.meta.dirname, "../../..");
const STORE = resolve(ROOT, ".future-local");
const WORKER = resolve(ROOT, "apps/worker");
const CF = resolve(ROOT, "node_modules/.bin/cf");
const LOCAL_DB_ID = "00000000-0000-4000-8000-000000000001";
export const fixtureVersion = "2026-09-28.2";
export type Mode = "demo" | "e2e" | "prod";

export function cleanEnvironment(): Record<string, string> {
	const env: Record<string, string> = {};
	for (const key of ["PATH", "HOME", "TMPDIR", "LANG", "CI"]) {
		if (process.env[key]) env[key] = process.env[key] as string;
	}
	return {
		...env,
		NODE_ENV: "test",
		CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV: "false",
	};
}

async function own(path: string, create: boolean) {
	await mkdir(STORE, { recursive: true });
	const canonicalStore = await realpath(STORE);
	if (canonicalStore !== STORE || !path.startsWith(`${STORE}${sep}`))
		throw new Error("Foreign storage root");
	if (create) await mkdir(path, { recursive: false });
	if (
		(await realpath(path)) !== path ||
		(process.getuid && (await stat(path)).uid !== process.getuid())
	)
		throw new Error("Foreign storage owner");
	const marker = resolve(path, "owner.json");
	if (create)
		await writeFile(marker, JSON.stringify({ app: "future", root: ROOT, path }), { mode: 0o600 });
	const record = JSON.parse(await readFile(marker, "utf8"));
	if (record.app !== "future" || record.root !== ROOT || record.path !== path)
		throw new Error("Invalid storage marker");
}

export async function resetDemo(store = STORE) {
	const path = resolve(store, "demo");
	await own(path, false);
	if (await Bun.file(resolve(path, "active.lock")).exists())
		throw new Error("Stop the Demo launcher before resetting its data");
	await rm(path, { recursive: true });
}

async function command(args: string[], cwd: string, env: Record<string, string>) {
	const proc = Bun.spawn([CF, ...args], {
		cwd,
		env,
		stdout: "pipe",
		stderr: "pipe",
	});
	const [out, err, code] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	]);
	if (code) throw new Error(`Cloudflare CLI failed: ${out}\n${err}`);
}

export async function startNative(mode: "demo" | "e2e", store = STORE) {
	if (store !== STORE && !store.startsWith(`${STORE}${sep}`))
		throw new Error("Foreign storage root");
	const id = randomUUID();
	const path = resolve(store, mode === "demo" ? "demo" : `runs/${id}`);
	await mkdir(resolve(store, "runs"), { recursive: true });
	const exists = await Bun.file(resolve(path, "owner.json")).exists();
	await own(path, !exists);
	const lock = resolve(path, "active.lock");
	await writeFile(lock, String(process.pid), { flag: "wx", mode: 0o600 });
	const configDir = resolve(STORE, `runtime-${id}`);
	await own(configDir, true);
	const boundary = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(request) {
			const url = new URL(request.url);
			if (url.pathname === "/api/authors/profile")
				return Response.json({
					name: "云杉示范家庭",
					avatar:
						"data:image/svg+xml," +
						encodeURIComponent(
							'<svg xmlns="http://www.w3.org/2000/svg" width="96" height="96"><rect width="96" height="96" rx="48" fill="#dce9dc"/><path d="M48 16 20 64h20v16h16V64h20Z" fill="#37634c"/></svg>',
						),
				});
			if (url.pathname === "/webhook/failure")
				return Response.json({ error: "Synthetic provider unavailable" }, { status: 503 });
			if (url.pathname === "/webhook")
				return Response.json(
					request.method === "GET"
						? {
								project_name: "Future Demo",
								environment: mode,
								total_backups: 1,
								recent_backups: [
									{
										id: "fixture-1",
										tag: "Synthetic family catalog",
										environment: mode,
										file_size: 18432,
										is_single_json: 1,
										created_at: "2026-09-28T00:00:00Z",
									},
								],
							}
						: { id: "demo-backup", success: true },
				);
			return new Response("Unknown fixture boundary", { status: 404 });
		},
	});
	const { privateKey, publicKey } = await generateKeyPair("RS256");
	const jwk = await exportJWK(publicKey);

	const config = {
		name: "future-local",
		compatibilityDate: WORKER_COMPATIBILITY_DATE,
		compatibilityFlags: [...WORKER_COMPATIBILITY_FLAGS],
	};
	const localEnv = {
		...cleanEnvironment(),
		FUTURE_PERSIST_TO: path,
		FUTURE_LOCAL_MODE: mode,
		FUTURE_LOCAL_EXTERNAL_ORIGIN: `http://127.0.0.1:${boundary.port}`,
		FUTURE_LOCAL_ACCESS_JWKS: JSON.stringify({ keys: [jwk] }),
		FUTURE_CF_ACCESS_TEAM_DOMAIN: "future-fixture.invalid",
		FUTURE_CF_ACCESS_AUD: id,
	};
	let proc: ReturnType<typeof Bun.spawn> | undefined;
	let stopped = false;
	async function stop() {
		if (stopped) return;
		stopped = true;
		boundary.stop(true);
		if (proc) {
			proc.kill();
			await proc.exited;
		}
		await own(path, false);
		await rm(lock, { force: true });
		if (mode === "e2e") await rm(path, { recursive: true });
		await own(configDir, false);
		await rm(configDir, { recursive: true });
	}
	try {
		await command(
			[
				"d1",
				"migrations",
				"apply",
				LOCAL_DB_ID,
				"--local",
				"--mode",
				"test",
				"--persist-to",
				path,
				"--dir",
				resolve(WORKER, "migrations"),
			],
			WORKER,
			localEnv,
		);
		const probe = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() });
		const port = probe.port;
		probe.stop(true);
		const log = Bun.file(resolve(configDir, "worker.log"));
		proc = Bun.spawn(
			[
				CF,
				"dev",
				"--mode",
				"test",
				"--",
				"--host",
				"127.0.0.1",
				"--port",
				String(port),
				"--strictPort",
				"--bypass-lock",
			],
			{ cwd: WORKER, env: localEnv, stdout: log, stderr: log },
		);
		const target = `http://127.0.0.1:${port}`;
		let ready = false;
		for (let i = 0; i < 150; i++) {
			if (proc.exitCode !== null) throw new Error(await log.text());
			try {
				if ((await fetch(`${target}/api/live`)).ok) {
					ready = true;
					break;
				}
			} catch {
				// Retry until the local worker starts serving /api/live.
			}
			await Bun.sleep(200);
		}
		if (!ready) throw new Error(`Worker startup timed out: ${await log.text()}`);
		async function request(pathname: string, init: RequestInit = {}) {
			const headers = new Headers(init.headers);
			if (!headers.has("authorization") && !headers.has("Cf-Access-Jwt-Assertion")) {
				const jwt = await new SignJWT({
					email: mode === "demo" ? "demo@example.invalid" : `e2e-${id}@example.invalid`,
				})
					.setProtectedHeader({ alg: "RS256" })
					.setIssuer("https://future-fixture.invalid")
					.setAudience(id)
					.setIssuedAt()
					.setExpirationTime("1h")
					.sign(privateKey);
				headers.set("Cf-Access-Jwt-Assertion", jwt);
			}
			headers.set("origin", target);
			return fetch(`${target}${pathname}`, { ...init, headers, redirect: "manual" });
		}
		async function seedSql(sql: string) {
			await own(path, false);
			const d1Dir = resolve(path, "v3/d1/miniflare-D1DatabaseObject");
			const entries = await readdir(d1Dir);
			const dbFile = entries.find((name) => name.endsWith(".sqlite") && name !== "metadata.sqlite");
			if (!dbFile) throw new Error(`Local D1 SQLite file not found in ${d1Dir}`);
			const sqlite = new Database(resolve(d1Dir, dbFile));
			try {
				sqlite.exec(sql);
			} finally {
				sqlite.close();
			}
		}
		return {
			seedSql,
			id,
			mode,
			path,
			target,
			request,
			stop,
			config,
			fixtureVersion,
			schemaHash: createHash("sha256")
				.update(await readFile(resolve(WORKER, "migrations/0001_initial.sql")))
				.digest("hex"),
		};
	} catch (error) {
		await stop();
		throw error;
	}
}
export type NativeInstance = Awaited<ReturnType<typeof startNative>>;
