import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { pruneAutomaticSnapshots } from "../src/backup";
import { type DesktopRuntime, startDesktopRuntime } from "../src/server";
import { DESKTOP_VERSION } from "../src/version";

interface BackupInfo {
	desktop: boolean;
	version: string;
	dataDir: string;
	databasePath: string;
	attachmentsDir: string;
	backupsDir: string;
	logsDir: string;
	backup: {
		automaticRetention: number;
		manualRetention: number;
		automaticSnapshots: string[];
	};
}

let root: string;
let dataDir: string;
let runtime: DesktopRuntime;

async function start(): Promise<DesktopRuntime> {
	return startDesktopRuntime({ dataDir, webRoot: join(root, "web"), port: 0 });
}

async function info(): Promise<BackupInfo> {
	const response = await fetch(`${runtime.url}/__local/info`);
	expect(response.status).toBe(200);
	return (await response.json()) as BackupInfo;
}

beforeAll(async () => {
	root = await mkdtemp(join(tmpdir(), "future-desktop-backup-"));
	dataDir = join(root, "data");
	const web = join(root, "web");
	await mkdir(web, { recursive: true });
	await writeFile(join(web, "index.html"), '<!doctype html><div id="root"></div>');
	runtime = await start();
});

afterAll(async () => {
	await runtime?.close();
	await rm(root, { recursive: true, force: true });
});

describe("desktop backup", () => {
	test("creates one automatic snapshot per day and reports info", async () => {
		const payload = await info();
		expect(payload.desktop).toBe(true);
		expect(payload.version).toBe(DESKTOP_VERSION);
		expect(payload.dataDir).toBe(resolve(dataDir));
		expect(payload.databasePath).toBe(join(resolve(dataDir), "future.sqlite"));
		expect(payload.attachmentsDir).toBe(join(resolve(dataDir), "attachments"));
		expect(payload.backupsDir).toBe(join(resolve(dataDir), "backups"));
		expect(payload.logsDir).toBe(join(resolve(dataDir), "logs"));
		expect(payload.backup.automaticRetention).toBe(7);
		expect(payload.backup.manualRetention).toBe(5);
		expect(payload.backup.automaticSnapshots).toHaveLength(1);
		expect(payload.backup.automaticSnapshots[0]).toMatch(/^future-\d{4}-\d{2}-\d{2}\.sqlite$/);
		const snapshot = await stat(
			join(payload.backupsDir, payload.backup.automaticSnapshots[0] ?? ""),
		);
		expect(snapshot.size).toBeGreaterThan(0);
	});

	test("rejects info and backup requests from another origin", async () => {
		const infoCross = await fetch(`${runtime.url}/__local/info`, {
			headers: { origin: "http://evil.example" },
		});
		expect(infoCross.status).toBe(403);
		const backupOriginCross = await fetch(`${runtime.url}/__local/backup`, {
			headers: { origin: "http://evil.example" },
		});
		expect(backupOriginCross.status).toBe(403);
		const backupRefererCross = await fetch(`${runtime.url}/__local/backup`, {
			headers: { referer: "http://evil.example/page" },
		});
		expect(backupRefererCross.status).toBe(403);
		const method = await fetch(`${runtime.url}/__local/backup`, { method: "POST" });
		expect(method.status).toBe(403);
	});

	test("downloads a full zip with manifest, consistent sqlite and attachments", async () => {
		const response = await fetch(`${runtime.url}/__local/backup`, {
			headers: { origin: runtime.url, referer: `${runtime.url}/settings` },
		});
		expect(response.status).toBe(200);
		expect(response.headers.get("content-type")).toBe("application/zip");
		const filename = response.headers.get("x-future-backup");
		expect(filename).toMatch(/^Future-backup-\d{8}-\d{6}(?:_\d+)?\.zip$/);
		expect(response.headers.get("content-disposition")).toBe(`attachment; filename="${filename}"`);
		const bytes = new Uint8Array(await response.arrayBuffer());
		expect(bytes.byteLength).toBe(Number(response.headers.get("content-length")));
		expect(bytes.byteLength).toBeGreaterThan(0);

		const archive = new Bun.Archive(bytes);
		const files = await archive.files();
		const manifestFile = files.get("manifest.json");
		expect(manifestFile).toBeDefined();
		if (!manifestFile) throw new Error("manifest.json missing from backup");
		const manifest = JSON.parse(await manifestFile.text()) as Record<string, unknown>;
		expect(manifest).toMatchObject({
			app: "future",
			formatVersion: 1,
			version: DESKTOP_VERSION,
			database: "future.sqlite",
			attachments: "attachments/",
		});
		expect(Number.isNaN(Date.parse(String(manifest.createdAt)))).toBe(false);

		const keys = [...files.keys()];
		expect(keys).toContain("future.sqlite");
		expect(keys).toContain("catalog.json");
		expect(keys.some((key) => /^attachments\/policies\/\d+\/.+\.png$/.test(key))).toBe(true);
		expect(keys.some((key) => /^attachments\/policies\/\d+\/.+\.pdf$/.test(key))).toBe(true);
		expect(keys.some((key) => key.endsWith(".png.metadata.json"))).toBe(true);
		expect(keys.some((key) => key.endsWith(".pdf.metadata.json"))).toBe(true);
		expect(keys.some((key) => /(?:^|\/)(?:\.snapshot|\.tmp|.*\.tmp)/.test(key))).toBe(false);
		expect(keys.every((key) => !key.includes("\\"))).toBe(true);
		for (const key of keys.filter((key) => key !== "manifest.json")) {
			const entry = files.get(key);
			expect(entry).toBeDefined();
			expect((await entry?.arrayBuffer())?.byteLength ?? 0).toBeGreaterThan(0);
		}

		const sqliteFile = files.get("future.sqlite");
		expect(sqliteFile).toBeDefined();
		if (!sqliteFile) throw new Error("future.sqlite missing from backup");
		const sqlite = new Uint8Array(await sqliteFile.arrayBuffer());
		expect(new TextDecoder().decode(sqlite.subarray(0, 15))).toBe("SQLite format 3");
		const snapshotPath = join(root, `verify-${Date.now()}.sqlite`);
		await writeFile(snapshotPath, sqlite);
		const snapshotDb = new Database(snapshotPath, { readonly: true });
		try {
			const row = snapshotDb.query("SELECT count(*) AS count FROM members").get() as {
				count: number;
			};
			expect(row.count).toBe(4);
		} finally {
			snapshotDb.close();
		}

		const stored = await stat(join(dataDir, "backups", filename ?? ""));
		expect(stored.size).toBe(bytes.byteLength);
	});

	test("supports HEAD and keeps at most five manual backups", async () => {
		for (let index = 0; index < 5; index++) {
			const response = await fetch(`${runtime.url}/__local/backup`);
			expect(response.status).toBe(200);
			await response.arrayBuffer();
		}
		const head = await fetch(`${runtime.url}/__local/backup`, { method: "HEAD" });
		expect(head.status).toBe(200);
		expect(head.headers.get("content-type")).toBe("application/zip");
		expect(head.headers.get("x-future-backup")).toMatch(/^Future-backup-/);
		expect((await head.arrayBuffer()).byteLength).toBe(0);

		const backupsDir = join(dataDir, "backups");
		const names = await readdir(backupsDir);
		const manual = names.filter((name) => /^Future-backup-.*\.zip$/.test(name));
		expect(manual).toHaveLength(5);
		expect(names.some((name) => /^future-\d{4}-\d{2}-\d{2}\.sqlite$/.test(name))).toBe(true);
		expect(names.some((name) => name.startsWith("."))).toBe(false);
	});

	test("restarting on the same day keeps a single automatic snapshot", async () => {
		const before = await info();
		await runtime.close();
		runtime = await start();
		const after = await info();
		expect(after.backup.automaticSnapshots).toEqual(before.backup.automaticSnapshots);
		expect(after.backup.automaticSnapshots).toHaveLength(1);
	});

	test("prunes only the oldest automatic snapshots beyond the retention limit", async () => {
		const dir = join(root, "prune");
		await mkdir(dir, { recursive: true });
		for (let day = 1; day <= 9; day++) {
			await writeFile(
				join(dir, `future-2026-01-${String(day).padStart(2, "0")}.sqlite`),
				"snapshot",
			);
		}
		await writeFile(join(dir, "future-notes.sqlite"), "keep me");
		await writeFile(join(dir, "Future-backup-20260101-000000.zip"), "keep me");
		await pruneAutomaticSnapshots(dir);
		const names = (await readdir(dir)).sort();
		expect(names).toHaveLength(9);
		expect(names).not.toContain("future-2026-01-01.sqlite");
		expect(names).not.toContain("future-2026-01-02.sqlite");
		expect(names).toContain("future-2026-01-03.sqlite");
		expect(names).toContain("future-2026-01-09.sqlite");
		expect(names).toContain("future-notes.sqlite");
		expect(names).toContain("Future-backup-20260101-000000.zip");
	});
});
