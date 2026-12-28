import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
	applyPendingRestore,
	prunePreRestoreBackups,
	RESTORE_EXIT_CODE,
	stageRestore,
} from "../src/restore";
import { type DesktopRuntime, startDesktopRuntime } from "../src/server";
import { DESKTOP_VERSION } from "../src/version";

let root: string;
let dataDir: string;
let webRoot: string;
let runtime: DesktopRuntime;
let initialBackupPath: string;
let initialBackupBytes: Uint8Array<ArrayBuffer>;
let backupSqliteBytes: Uint8Array<ArrayBuffer>;
let backupAttachmentCount = 0;

async function start(extra: { onRestartRequested?: (code: number) => void } = {}) {
	return startDesktopRuntime({ dataDir, webRoot, port: 0, ...extra });
}

async function openSession(rt: DesktopRuntime): Promise<string> {
	const response = await fetch(`${rt.url}/__local/start`, {
		method: "POST",
		headers: { origin: rt.url, "content-type": "application/json" },
		body: "{}",
	});
	expect(response.status).toBe(200);
	return ((await response.json()) as { id: string }).id;
}

async function members(rt: DesktopRuntime): Promise<Array<{ name: string }>> {
	const session = await openSession(rt);
	const response = await fetch(`${rt.url}/__instance/${session}/api/members`);
	expect(response.status).toBe(200);
	return (await response.json()) as Array<{ name: string }>;
}

async function addMember(rt: DesktopRuntime, name: string): Promise<number> {
	const session = await openSession(rt);
	const response = await fetch(`${rt.url}/__instance/${session}/api/members`, {
		method: "POST",
		headers: { origin: rt.url, "content-type": "application/json" },
		body: JSON.stringify({
			name,
			relation: "Child",
			gender: "F",
			birthDate: "1990-08-21",
			hasSocialInsurance: false,
		}),
	});
	expect(response.status).toBe(201);
	return ((await response.json()) as { id: number }).id;
}

async function attachmentNames(rt: DesktopRuntime): Promise<string[]> {
	const session = await openSession(rt);
	const policies = (await fetch(`${rt.url}/__instance/${session}/api/policies`).then((res) =>
		res.json(),
	)) as Array<{ id: number }>;
	const response = await fetch(
		`${rt.url}/__instance/${session}/api/policies/${policies[0]?.id}/attachments`,
	);
	expect(response.status).toBe(200);
	return ((await response.json()) as Array<{ filename: string }>).map((item) => item.filename);
}

async function writeZip(
	name: string,
	entries: Record<string, string | Uint8Array>,
): Promise<string> {
	const path = join(root, name);
	await Bun.Archive.write(path, entries);
	return path;
}

function countMembers(databasePath: string): number {
	const db = new Database(databasePath, { readonly: true });
	try {
		return (db.query("SELECT count(*) AS count FROM members").get() as { count: number }).count;
	} finally {
		db.close();
	}
}

beforeAll(async () => {
	root = await mkdtemp(join(tmpdir(), "future-desktop-restore-"));
	dataDir = join(root, "data");
	webRoot = join(root, "web");
	await mkdir(webRoot, { recursive: true });
	await writeFile(join(webRoot, "index.html"), '<!doctype html><div id="root"></div>');
	runtime = await start();
});

afterAll(async () => {
	await runtime?.close();
	await rm(root, { recursive: true, force: true });
});

describe("desktop restore", () => {
	test("full backup includes catalog marker and database bytes for restore fixtures", async () => {
		const response = await fetch(`${runtime.url}/__local/backup`, {
			headers: { origin: runtime.url, referer: `${runtime.url}/settings` },
		});
		expect(response.status).toBe(200);
		initialBackupBytes = new Uint8Array(await response.arrayBuffer());
		initialBackupPath = join(root, "initial-backup.zip");
		await writeFile(initialBackupPath, initialBackupBytes);

		const files = await new Bun.Archive(initialBackupBytes).files();
		const sqlite = files.get("future.sqlite");
		expect(sqlite).toBeDefined();
		if (!sqlite) throw new Error("future.sqlite missing");
		backupSqliteBytes = new Uint8Array(await sqlite.arrayBuffer());
		expect(backupSqliteBytes.byteLength).toBeGreaterThan(0);
		expect(files.get("catalog.json")).toBeDefined();
		backupAttachmentCount = [...files.keys()].filter((key) =>
			key.startsWith("attachments/"),
		).length;
		expect(backupAttachmentCount).toBe(4);
	});

	test("stages and applies a pending restore while preserving pre-restore data", async () => {
		await addMember(runtime, "Before Restore");
		await writeFile(join(dataDir, "attachments", "extra-note.txt"), "old attachment");
		expect(await members(runtime)).toHaveLength(5);
		await runtime.close();

		const beforeSnapshots = (await readdir(join(dataDir, "backups"))).filter((name) =>
			/^future-\d{4}-\d{2}-\d{2}\.sqlite$/.test(name),
		);
		const staged = await stageRestore(dataDir, initialBackupPath);
		expect(staged).toEqual({ version: DESKTOP_VERSION, attachments: backupAttachmentCount });
		expect(await stat(join(dataDir, ".restore-staging")).then((info) => info.isDirectory())).toBe(
			true,
		);
		expect(await countMembers(join(dataDir, "future.sqlite"))).toBe(5);

		const applied = await applyPendingRestore(dataDir);
		expect(applied.applied).toBe(true);
		expect(applied.version).toBe(DESKTOP_VERSION);
		expect(await stat(join(dataDir, ".restore-staging")).catch(() => null)).toBeNull();
		expect(await countMembers(join(dataDir, "future.sqlite"))).toBe(4);
		expect(await stat(join(dataDir, "attachments", "extra-note.txt")).catch(() => null)).toBeNull();
		expect(await stat(join(dataDir, "catalog.json")).then((info) => info.isFile())).toBe(true);

		const preDir = applied.preRestoreDir;
		expect(preDir).toBeTruthy();
		if (!preDir) throw new Error("pre-restore dir missing");
		expect(await countMembers(join(preDir, "future.sqlite"))).toBe(5);
		expect(await Bun.file(join(preDir, "attachments", "extra-note.txt")).text()).toBe(
			"old attachment",
		);
		const afterSnapshots = (await readdir(join(dataDir, "backups"))).filter((name) =>
			/^future-\d{4}-\d{2}-\d{2}\.sqlite$/.test(name),
		);
		expect(afterSnapshots).toEqual(beforeSnapshots);

		runtime = await start();
		expect((await members(runtime)).map((member) => member.name)).toEqual([
			"林知远",
			"陈映秋",
			"林小满",
			"林青山",
		]);
		expect(await attachmentNames(runtime)).toEqual([
			"family-protection.png",
			"family-protection.pdf",
		]);
	});

	test("HTTP restore validates requests, stages the upload, and requests exit code 42", async () => {
		await addMember(runtime, "Before HTTP Restore");
		expect(await members(runtime)).toHaveLength(5);

		const crossOrigin = await fetch(`${runtime.url}/__local/restore`, {
			method: "POST",
			headers: { origin: "http://evil.example", "content-type": "application/zip" },
			body: initialBackupBytes,
		});
		expect(crossOrigin.status).toBe(403);
		const crossReferer = await fetch(`${runtime.url}/__local/restore`, {
			method: "POST",
			headers: { referer: "http://evil.example/page", "content-type": "application/zip" },
			body: initialBackupBytes,
		});
		expect(crossReferer.status).toBe(403);
		const wrongMethod = await fetch(`${runtime.url}/__local/restore`);
		expect(wrongMethod.status).toBe(405);
		const wrongType = await fetch(`${runtime.url}/__local/restore`, {
			method: "POST",
			headers: { origin: runtime.url, "content-type": "text/plain" },
			body: initialBackupBytes,
		});
		expect(wrongType.status).toBe(415);
		const wrongContentType = await fetch(`${runtime.url}/__local/restore`, {
			method: "POST",
			headers: { origin: runtime.url, "content-type": "application/json" },
			body: "{}",
		});
		expect(wrongContentType.status).toBe(415);

		await runtime.close();
		const exitCodes: number[] = [];
		runtime = await start({ onRestartRequested: (code) => exitCodes.push(code) });
		expect(await members(runtime)).toHaveLength(5);
		const errorResponse = await fetch(`${runtime.url}/__local/restore`, {
			method: "POST",
			headers: { origin: runtime.url, "content-type": "application/zip" },
			body: new Uint8Array([1, 2, 3]),
		});
		expect(errorResponse.status).toBe(400);
		expect(((await errorResponse.json()) as { error: string }).error).toBeTruthy();
		await Bun.sleep(180);
		expect(exitCodes).toEqual([]);

		const accepted = await fetch(`${runtime.url}/__local/restore`, {
			method: "POST",
			headers: {
				origin: runtime.url,
				referer: `${runtime.url}/settings`,
				"content-type": "application/zip",
			},
			body: initialBackupBytes,
		});
		expect(accepted.status).toBe(200);
		const payload = (await accepted.json()) as {
			ok: boolean;
			restartRequired: boolean;
			exitCode: number;
			version: string;
			attachments: number;
		};
		expect(payload).toMatchObject({
			ok: true,
			restartRequired: true,
			exitCode: RESTORE_EXIT_CODE,
			version: DESKTOP_VERSION,
			attachments: backupAttachmentCount,
		});
		expect(RESTORE_EXIT_CODE).toBe(42);
		const deadline = Date.now() + 2000;
		while (exitCodes.length === 0 && Date.now() < deadline) await Bun.sleep(20);
		expect(exitCodes).toEqual([42]);

		await runtime.close();
		runtime = await start();
		expect((await members(runtime)).map((member) => member.name)).toEqual([
			"林知远",
			"陈映秋",
			"林小满",
			"林青山",
		]);
		expect(await attachmentNames(runtime)).toEqual([
			"family-protection.png",
			"family-protection.pdf",
		]);
	});

	test("rejects invalid manifests, archives, sqlite files and incomplete staging", async () => {
		const manifestText = await (
			await new Bun.Archive(initialBackupBytes).files()
		)
			.get("manifest.json")
			?.text();
		expect(manifestText).toBeTruthy();
		if (!manifestText) throw new Error("manifest missing");
		const manifest = JSON.parse(manifestText) as Record<string, unknown>;

		const badManifest = await writeZip("bad-manifest.zip", {
			"manifest.json": JSON.stringify({ ...manifest, app: "other" }),
			"future.sqlite": backupSqliteBytes,
		});
		await expect(stageRestore(dataDir, badManifest)).rejects.toThrow(/manifest/);

		const missingSqlite = await writeZip("missing-sqlite.zip", {
			"manifest.json": manifestText,
		});
		await expect(stageRestore(dataDir, missingSqlite)).rejects.toThrow(/future\.sqlite/);

		const unknownEntry = await writeZip("unknown-entry.zip", {
			"manifest.json": manifestText,
			"future.sqlite": backupSqliteBytes,
			"evil.txt": "unexpected",
		});
		await expect(stageRestore(dataDir, unknownEntry)).rejects.toThrow(/未知条目/);

		const badSqlite = await writeZip("bad-sqlite.zip", {
			"manifest.json": manifestText,
			"future.sqlite": new Uint8Array([1, 2, 3, 4]),
		});
		await expect(stageRestore(dataDir, badSqlite)).rejects.toThrow(/SQLite|数据库/);

		const notZip = join(root, "not-a-zip.zip");
		await writeFile(notZip, "not an archive");
		await expect(stageRestore(dataDir, notZip)).rejects.toThrow(/备份压缩包/);
		expect(await stat(join(dataDir, ".restore-staging")).catch(() => null)).toBeNull();

		const staging = join(dataDir, ".restore-staging");
		await mkdir(staging, { recursive: true });
		await writeFile(join(staging, "future.sqlite"), backupSqliteBytes);
		const countBefore = countMembers(join(dataDir, "future.sqlite"));
		const applied = await applyPendingRestore(dataDir);
		expect(applied.applied).toBe(false);
		expect(await stat(staging).catch(() => null)).toBeNull();
		expect(countMembers(join(dataDir, "future.sqlite"))).toBe(countBefore);
	});

	test("retains only the newest pre-restore directories and ignores other backups", async () => {
		const retentionRoot = join(root, "retention");
		const backupsDir = join(retentionRoot, "backups");
		for (const stamp of [
			"20260101-000000",
			"20260102-000000",
			"20260103-000000",
			"20260104-000000",
		]) {
			await mkdir(join(backupsDir, `pre-restore-${stamp}`), { recursive: true });
		}
		await writeFile(join(backupsDir, "future-2026-01-01.sqlite"), "keep");
		await writeFile(join(backupsDir, "Future-backup-20260101-000000.zip"), "keep");
		await prunePreRestoreBackups(retentionRoot);
		const names = (await readdir(backupsDir)).sort();
		expect(names.filter((name) => name.startsWith("pre-restore-"))).toEqual([
			"pre-restore-20260103-000000",
			"pre-restore-20260104-000000",
		]);
		expect(names).toContain("future-2026-01-01.sqlite");
		expect(names).toContain("Future-backup-20260101-000000.zip");
	});
});
