import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { mkdir, open, rm, stat } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";

import { FIXTURE_VERSION, seedCatalog, type SeedTarget } from "../../worker/local/fixtures";
import migration0001 from "../../worker/migrations/0001_initial.sql" with { type: "text" };
import workerApp from "../../worker/src/index";
import {
	AUTOMATIC_RETENTION,
	createAutomaticSnapshot,
	createFullBackup,
	listAutomaticSnapshots,
	MANUAL_RETENTION,
} from "./backup";
import { SqliteD1 } from "./d1";
import { createFixtureAuth, FIXTURE_TEAM_DOMAIN } from "./fixture-auth";
import { DATABASE_FILENAME, migrateLegacyDatabase } from "./migrate";
import { LocalR2 } from "./r2";
import { applyPendingRestore, MAX_RESTORE_BYTES, RESTORE_EXIT_CODE, stageRestore } from "./restore";
import { DESKTOP_VERSION } from "./version";

type WorkerEnv = Parameters<typeof workerApp.fetch>[1];

export interface DesktopRuntimeOptions {
	dataDir: string;
	webRoot: string;
	port?: number;
	seed?: boolean;
	onRestartRequested?: (code: number) => void;
}

export interface DesktopRuntime {
	url: string;
	port: number;
	id: string;
	dataDir: string;
	webRoot: string;
	close(): Promise<void>;
}

const MIGRATIONS: ReadonlyArray<readonly [name: string, sql: string]> = [
	["0001_initial", migration0001],
];

const CONTENT_SECURITY_POLICY = [
	"default-src 'self'",
	"script-src 'self' 'unsafe-inline'",
	"style-src 'self' 'unsafe-inline'",
	"img-src 'self' data: blob:",
	"font-src 'self' data:",
	"connect-src 'self'",
	"object-src 'none'",
	"base-uri 'self'",
	"form-action 'self'",
	"frame-ancestors 'none'",
].join("; ");

function hardenResponse(response: Response): Response {
	const headers = new Headers(response.headers);
	if (!headers.has("content-security-policy"))
		headers.set("content-security-policy", CONTENT_SECURITY_POLICY);
	if (!headers.has("x-content-type-options")) headers.set("x-content-type-options", "nosniff");
	if (!headers.has("referrer-policy")) headers.set("referrer-policy", "no-referrer");
	if (!headers.has("x-frame-options")) headers.set("x-frame-options", "DENY");
	if (!headers.has("permissions-policy"))
		headers.set("permissions-policy", "camera=(), microphone=(), geolocation=()");
	return new Response(response.body, {
		status: response.status,
		statusText: response.statusText,
		headers,
	});
}

function migrateLegacyMigrationsTable(db: Database): void {
	const tables = new Set(
		(
			db
				.query(
					"SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('_future_migrations', '_surety_migrations')",
				)
				.all() as Array<{ name: string }>
		).map((row) => row.name),
	);
	if (tables.has("_surety_migrations") && !tables.has("_future_migrations"))
		db.exec("ALTER TABLE _surety_migrations RENAME TO _future_migrations");
}

function applyMigrations(db: Database): void {
	migrateLegacyMigrationsTable(db);
	db.exec(
		"CREATE TABLE IF NOT EXISTS _future_migrations (name TEXT PRIMARY KEY, applied_at INTEGER NOT NULL)",
	);
	const applied = new Set(
		(db.query("SELECT name FROM _future_migrations").all() as { name: string }[]).map(
			(row) => row.name,
		),
	);
	const insert = db.query("INSERT INTO _future_migrations (name, applied_at) VALUES (?, ?)");
	for (const [name, sql] of MIGRATIONS) {
		if (applied.has(name)) continue;
		db.exec("BEGIN");
		try {
			db.exec(sql);
			insert.run(name, Date.now());
			db.exec("COMMIT");
		} catch (error) {
			db.exec("ROLLBACK");
			throw error;
		}
	}
}

const AUTHOR_AVATAR =
	"data:image/svg+xml," +
	encodeURIComponent(
		'<svg xmlns="http://www.w3.org/2000/svg" width="96" height="96"><rect width="96" height="96" rx="48" fill="#dce9dc"/><path d="M48 16 20 64h20v16h16V64h20Z" fill="#37634c"/></svg>',
	);

function fixtureBoundary(request: Request, url: URL): Response | null {
	if (url.pathname === "/api/authors/profile")
		return Response.json({ name: "本地用户", avatar: AUTHOR_AVATAR });
	if (url.pathname === "/webhook/failure")
		return Response.json({ error: "Synthetic provider unavailable" }, { status: 503 });
	if (url.pathname === "/webhook") {
		if (request.method === "GET")
			return Response.json({
				project_name: "Future Demo",
				environment: "demo",
				total_backups: 1,
				recent_backups: [
					{
						id: "fixture-1",
						tag: "Synthetic family catalog",
						environment: "demo",
						file_size: 18432,
						is_single_json: 1,
						created_at: "2026-09-28T00:00:00Z",
					},
				],
			});
		return Response.json({ id: "demo-backup", success: true });
	}
	return null;
}

function contentTypeFor(path: string): string {
	const file = Bun.file(path);
	return file.type || "application/octet-stream";
}

async function serveStatic(request: Request, url: URL, webRoot: string): Promise<Response> {
	if (request.method !== "GET" && request.method !== "HEAD")
		return new Response("Method Not Allowed", { status: 405 });
	let pathname: string;
	try {
		pathname = decodeURIComponent(url.pathname);
	} catch {
		return new Response("Bad Request", { status: 400 });
	}
	const relativePath = pathname.replace(/^\/+/, "");
	if (relativePath) {
		const target = resolve(webRoot, relativePath);
		const rel = relative(webRoot, target);
		if (rel && !rel.startsWith("..") && !isAbsolute(rel)) {
			const info = await stat(target).catch(() => null);
			if (info?.isFile()) {
				const headers = new Headers({
					"content-type": contentTypeFor(target),
					"cache-control": relativePath.startsWith("assets/")
						? "public, max-age=31536000, immutable"
						: "no-cache",
				});
				if (request.method === "HEAD") {
					headers.set("content-length", String(info.size));
					return new Response(null, { headers });
				}
				return new Response(Bun.file(target), { headers });
			}
		}
		const lastSegment = relativePath.split("/").pop() ?? "";
		if (lastSegment.includes(".")) return new Response("Not Found", { status: 404 });
	}
	const index = join(webRoot, "index.html");
	const indexInfo = await stat(index).catch(() => null);
	if (!indexInfo?.isFile()) return new Response("SPA build missing", { status: 500 });
	const headers = new Headers({
		"content-type": "text/html; charset=utf-8",
		"cache-control": "no-store",
	});
	if (request.method === "HEAD") {
		headers.set("content-length", String(indexInfo.size));
		return new Response(null, { headers });
	}
	return new Response(Bun.file(index), { headers });
}

function json(data: unknown, init?: ResponseInit): Response {
	const headers = new Headers(init?.headers);
	headers.set("content-type", "application/json; charset=utf-8");
	headers.set("cache-control", "no-store");
	return Response.json(data, { ...init, headers });
}

async function receiveUpload(
	request: Request,
	uploadPath: string,
): Promise<{ ok: true; bytes: number } | { ok: false; status: number; error: string }> {
	if (!request.body) return { ok: false, status: 400, error: "请求体为空" };
	const handle = await open(uploadPath, "w");
	let total = 0;
	try {
		const reader = request.body.getReader();
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			total += value.byteLength;
			if (total > MAX_RESTORE_BYTES) {
				await reader.cancel().catch(() => {});
				return { ok: false, status: 413, error: "备份文件超过 512 MiB 限制" };
			}
			await handle.write(value);
		}
		return { ok: true, bytes: total };
	} catch (error) {
		return {
			ok: false,
			status: 400,
			error: `上传备份失败: ${error instanceof Error ? error.message : String(error)}`,
		};
	} finally {
		await handle.close().catch(() => {});
	}
}

export async function startDesktopRuntime(options: DesktopRuntimeOptions): Promise<DesktopRuntime> {
	const dataDir = resolve(options.dataDir);
	const webRoot = resolve(options.webRoot);
	const indexInfo = await stat(join(webRoot, "index.html")).catch(() => null);
	if (!indexInfo?.isFile())
		throw new Error(`SPA build not found at ${webRoot}; run "bun run build" first`);

	await mkdir(dataDir, { recursive: true });
	await applyPendingRestore(dataDir);
	await migrateLegacyDatabase(dataDir);
	const databasePath = join(dataDir, DATABASE_FILENAME);
	const attachmentsDir = join(dataDir, "attachments");
	const backupsDir = join(dataDir, "backups");
	const logsDir = join(dataDir, "logs");
	const db = new Database(databasePath, { create: true });
	db.exec("PRAGMA journal_mode = WAL");
	db.exec("PRAGMA foreign_keys = ON");
	db.exec("PRAGMA busy_timeout = 5000");
	applyMigrations(db);

	const d1 = new SqliteD1(db);
	const r2 = new LocalR2(attachmentsDir);
	const fixture = await createFixtureAuth();
	const sessionId = randomUUID();

	let origin = "";
	let hostHeader = "";
	const makeEnv = (): WorkerEnv =>
		({
			DB: d1,
			ATTACHMENTS: r2,
			ENVIRONMENT: "local",
			LOCAL_MODE: "demo",
			LOCAL_ACCESS_JWKS: fixture.jwks,
			LOCAL_EXTERNAL_ORIGIN: origin,
			CF_ACCESS_TEAM_DOMAIN: FIXTURE_TEAM_DOMAIN,
			CF_ACCESS_AUD: fixture.audience,
		}) as unknown as WorkerEnv;
	let env = makeEnv();

	async function forwardApi(request: Request, apiPathAndSearch: string): Promise<Response> {
		const headers = new Headers(request.headers);
		headers.set("host", hostHeader);
		headers.delete("cookie");
		headers.set("Cf-Access-Jwt-Assertion", await fixture.sign());
		const init: RequestInit = { method: request.method, headers, redirect: "manual" };
		if (request.method !== "GET" && request.method !== "HEAD")
			init.body = await request.arrayBuffer();
		return workerApp.fetch(new Request(`${origin}${apiPathAndSearch}`, init), env);
	}

	async function callWorker(pathname: string, init?: RequestInit): Promise<Response> {
		const headers = new Headers(init?.headers);
		headers.set("host", hostHeader);
		headers.delete("cookie");
		headers.set("origin", origin);
		headers.set("Cf-Access-Jwt-Assertion", await fixture.sign());
		const request = new Request(`${origin}${pathname}`, { ...(init ?? {}), headers });
		return workerApp.fetch(request, env);
	}

	function isSameOrigin(request: Request): boolean {
		const requestOrigin = request.headers.get("origin");
		if (requestOrigin !== null && requestOrigin !== origin) return false;
		const referer = request.headers.get("referer");
		if (referer !== null && referer !== origin && !referer.startsWith(`${origin}/`)) return false;
		return true;
	}

	const handler = async (request: Request): Promise<Response> => {
		const url = new URL(request.url);
		if (url.hostname !== "127.0.0.1" && url.hostname !== "localhost")
			return new Response("Invalid local host", { status: 403 });
		const pathname = url.pathname;

		if (pathname.startsWith("/__local/")) {
			if (
				request.method !== "GET" &&
				request.method !== "HEAD" &&
				pathname !== "/__local/restore"
			) {
				if ((request.headers.get("origin") ?? "") !== origin)
					return new Response("Same-origin request required", { status: 403 });
			}
			if (pathname === "/__local/capability")
				return json({ local: true, locked: true, initial: "demo", visible: false, desktop: true });
			if (pathname === "/__local/start") {
				if (request.method !== "POST") return new Response("Method Not Allowed", { status: 405 });
				return json({
					id: sessionId,
					mode: "demo",
					locked: true,
					visible: false,
					desktop: true,
					fixtureVersion: FIXTURE_VERSION,
				});
			}
			if (pathname === "/__local/switch")
				return json(
					{ error: "Environment switching is disabled in the desktop runtime" },
					{
						status: 403,
					},
				);
			if (pathname === "/__local/info") {
				if (request.method !== "GET") return new Response("Method Not Allowed", { status: 405 });
				if (!isSameOrigin(request))
					return new Response("Cross-origin request rejected", { status: 403 });
				return json({
					desktop: true,
					version: DESKTOP_VERSION,
					dataDir,
					databasePath,
					attachmentsDir,
					backupsDir,
					logsDir,
					backup: {
						automaticRetention: AUTOMATIC_RETENTION,
						manualRetention: MANUAL_RETENTION,
						automaticSnapshots: await listAutomaticSnapshots(backupsDir),
					},
				});
			}
			if (pathname === "/__local/backup") {
				if (request.method !== "GET" && request.method !== "HEAD")
					return new Response("Method Not Allowed", { status: 405 });
				if (!isSameOrigin(request))
					return new Response("Cross-origin request rejected", { status: 403 });
				try {
					const backup = await createFullBackup(db, dataDir);
					const headers = new Headers({
						"content-type": "application/zip",
						"content-disposition": `attachment; filename="${backup.filename}"`,
						"cache-control": "no-store",
						"x-future-backup": backup.filename,
						"content-length": String(backup.size),
					});
					if (request.method === "HEAD") return new Response(null, { headers });
					return new Response(Bun.file(backup.path), { headers });
				} catch (error) {
					console.error("[future-runtime] backup failed:", error);
					return json(
						{ error: error instanceof Error ? error.message : "Backup failed" },
						{ status: 500 },
					);
				}
			}
			if (pathname === "/__local/restore") {
				if (request.method !== "POST") return new Response("Method Not Allowed", { status: 405 });
				if (!isSameOrigin(request))
					return json({ error: "Cross-origin request rejected" }, { status: 403 });
				const contentType = (request.headers.get("content-type") ?? "")
					.split(";")[0]
					?.trim()
					.toLowerCase();
				if (contentType !== "application/zip" && contentType !== "application/octet-stream")
					return json(
						{ error: "Content-Type must be application/zip or application/octet-stream" },
						{ status: 415 },
					);
				const declared = Number(request.headers.get("content-length") ?? "");
				if (Number.isFinite(declared) && declared > MAX_RESTORE_BYTES)
					return json({ error: "备份文件超过 512 MiB 限制" }, { status: 413 });
				const uploadPath = join(dataDir, `.restore-upload-${randomUUID()}.zip`);
				const upload = await receiveUpload(request, uploadPath);
				if (!upload.ok) {
					await rm(uploadPath, { force: true }).catch(() => {});
					return json({ error: upload.error }, { status: upload.status });
				}
				let staged: Awaited<ReturnType<typeof stageRestore>>;
				try {
					staged = await stageRestore(dataDir, uploadPath);
				} catch (error) {
					await rm(uploadPath, { force: true }).catch(() => {});
					return json(
						{ error: error instanceof Error ? error.message : "Restore validation failed" },
						{ status: 400 },
					);
				}
				await rm(uploadPath, { force: true }).catch(() => {});
				setTimeout(() => {
					options.onRestartRequested?.(RESTORE_EXIT_CODE);
				}, 100);
				return json({
					ok: true,
					restartRequired: true,
					exitCode: RESTORE_EXIT_CODE,
					message: "备份已验证，正在恢复...",
					version: staged.version,
					attachments: staged.attachments,
				});
			}
			return new Response("Not Found", { status: 404 });
		}

		const boundary = fixtureBoundary(request, url);
		if (boundary) return boundary;

		if (pathname.startsWith("/__instance/")) {
			const match = /^\/__instance\/([^/]+)(\/api(?:\/.*)?)$/.exec(pathname);
			if (!match) return new Response("Not Found", { status: 404 });
			if (match[1] !== sessionId)
				return new Response("Instance expired; reload the application", { status: 410 });
			return forwardApi(request, `${match[2]}${url.search}`);
		}
		if (pathname === "/api/live") return forwardApi(request, `${pathname}${url.search}`);
		if (pathname === "/api" || pathname.startsWith("/api/"))
			return new Response("Instance identifier required", { status: 404 });
		return serveStatic(request, url, webRoot);
	};

	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: options.port ?? 0,
		maxRequestBodySize: MAX_RESTORE_BYTES + 1024 * 1024,
		async fetch(request) {
			return hardenResponse(await handler(request));
		},
		error(error) {
			console.error("[future-runtime]", error);
			return hardenResponse(new Response("Internal Server Error", { status: 500 }));
		},
	});
	origin = `http://127.0.0.1:${server.port}`;
	hostHeader = `127.0.0.1:${server.port}`;
	env = makeEnv();

	let closed = false;
	const close = async (): Promise<void> => {
		if (closed) return;
		closed = true;
		await server.stop(true);
		try {
			db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
		} catch {
			// Closing the database still checkpoints; ignore a busy checkpoint here.
		}
		db.close();
	};

	try {
		if (options.seed !== false) {
			const target: SeedTarget = {
				path: dataDir,
				fixtureVersion: FIXTURE_VERSION,
				request: (pathname, init) => callWorker(pathname, init),
				seedSql: async (sql) => {
					db.exec(sql);
				},
			};
			await seedCatalog(target, true);
		}
		try {
			await createAutomaticSnapshot(db, dataDir);
		} catch (error) {
			console.error("[future-runtime] automatic snapshot failed:", error);
		}
	} catch (error) {
		await close();
		throw error;
	}

	return {
		url: origin,
		port: server.port ?? options.port ?? 0,
		id: sessionId,
		dataDir,
		webRoot,
		close,
	};
}
