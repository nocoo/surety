import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { listAutomaticSnapshots } from "../src/backup";
import { applyPendingRestore, stageRestore } from "../src/restore";
import { type DesktopRuntime, startDesktopRuntime } from "../src/server";

let root: string;
let runtime: DesktopRuntime | undefined;

async function stop(): Promise<void> {
	if (runtime) {
		await runtime.close();
		runtime = undefined;
	}
}

function tableNames(databasePath: string): string[] {
	const db = new Database(databasePath, { readonly: true });
	try {
		return (
			db.query("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{
				name: string;
			}>
		).map((row) => row.name);
	} finally {
		db.close();
	}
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

async function memberNames(rt: DesktopRuntime): Promise<string[]> {
	const session = await openSession(rt);
	const response = await fetch(`${rt.url}/__instance/${session}/api/members`);
	expect(response.status).toBe(200);
	return ((await response.json()) as Array<{ name: string }>).map((member) => member.name);
}

beforeAll(async () => {
	root = await mkdtemp(join(tmpdir(), "future-desktop-migration-"));
});

afterAll(async () => {
	await stop();
	await rm(root, { recursive: true, force: true });
});

describe("legacy Surety data compatibility", () => {
	test("upgrades a legacy surety.sqlite database to future.sqlite and renames the migration table", async () => {
		const dataDir = join(root, "legacy-db");
		const webRoot = join(root, "web");
		await mkdir(dataDir, { recursive: true });
		await mkdir(webRoot, { recursive: true });
		await writeFile(join(webRoot, "index.html"), '<!doctype html><div id="root"></div>');

		// Produce a realistic catalog, then rewrite it into the pre-rename layout.
		runtime = await startDesktopRuntime({ dataDir, webRoot, port: 0 });
		const seeded = await memberNames(runtime);
		expect(seeded).toHaveLength(4);
		await runtime.close();
		runtime = undefined;
		await rename(join(dataDir, "future.sqlite"), join(dataDir, "surety.sqlite"));
		for (const suffix of ["-wal", "-shm"]) {
			const source = join(dataDir, `future.sqlite${suffix}`);
			const present = await readdir(dataDir)
				.then((names) => names.includes(`future.sqlite${suffix}`))
				.catch(() => false);
			if (present) await rename(source, join(dataDir, `surety.sqlite${suffix}`));
		}
		const legacy = new Database(join(dataDir, "surety.sqlite"));
		legacy.exec("ALTER TABLE _future_migrations RENAME TO _surety_migrations");
		legacy.close();
		expect(tableNames(join(dataDir, "surety.sqlite"))).toContain("_surety_migrations");

		runtime = await startDesktopRuntime({ dataDir, webRoot, port: 0 });
		expect(await memberNames(runtime)).toEqual(seeded);
		await runtime.close();
		runtime = undefined;

		const names = await readdir(dataDir);
		expect(names).toContain("future.sqlite");
		expect(names).toContain("surety.sqlite"); // legacy copy is left in place
		const tables = tableNames(join(dataDir, "future.sqlite"));
		expect(tables).toContain("_future_migrations");
		expect(tables).not.toContain("_surety_migrations");
	});

	test("keeps retention and listing compatible with pre-rename backup names", async () => {
		const backupsDir = join(root, "legacy-backups");
		await mkdir(backupsDir, { recursive: true });
		await writeFile(join(backupsDir, "surety-2026-01-01.sqlite"), "old snapshot");
		await writeFile(join(backupsDir, "future-2026-01-02.sqlite"), "new snapshot");
		await writeFile(join(backupsDir, "Surety-backup-20260101-000000.zip"), "old manual");
		await writeFile(join(backupsDir, "Future-backup-20260102-000000.zip"), "new manual");
		const listed = await listAutomaticSnapshots(backupsDir);
		expect(listed).toContain("surety-2026-01-01.sqlite");
		expect(listed).toContain("future-2026-01-02.sqlite");
	});

	test("restores a pre-rename backup archive (app=surety, surety.sqlite)", async () => {
		const sourceDir = join(root, "legacy-source");
		const targetDir = join(root, "legacy-target");
		const webRoot = join(root, "web");
		await mkdir(sourceDir, { recursive: true });
		await mkdir(targetDir, { recursive: true });
		runtime = await startDesktopRuntime({ dataDir: sourceDir, webRoot, port: 0 });
		// Capture a consistent snapshot of the legacy database and wrap it in a
		// Surety-era archive (manifest app=surety, entry surety.sqlite).
		const response = await fetch(`${runtime.url}/__local/backup`);
		expect(response.status).toBe(200);
		const current = await new Bun.Archive(new Uint8Array(await response.arrayBuffer())).files();
		const sqlite = current.get("future.sqlite");
		if (!sqlite) throw new Error("future.sqlite missing from new backup");
		const legacyManifest = JSON.stringify(
			{
				app: "surety",
				formatVersion: 1,
				version: "2.3.18",
				createdAt: new Date().toISOString(),
				database: "surety.sqlite",
				attachments: "attachments/",
			},
			null,
			2,
		);
		const legacyZip = join(root, "legacy-backup.zip");
		await Bun.Archive.write(legacyZip, {
			"manifest.json": legacyManifest,
			"surety.sqlite": new Uint8Array(await sqlite.arrayBuffer()),
		});
		await runtime.close();
		runtime = undefined;

		// Restore the legacy archive onto a fresh target data directory.
		const staged = await stageRestore(targetDir, legacyZip);
		expect(staged.version).toBe("2.3.18");
		const applied = await applyPendingRestore(targetDir);
		expect(applied.applied).toBe(true);
		expect(await readdir(targetDir)).toContain("future.sqlite");
		runtime = await startDesktopRuntime({ dataDir: targetDir, webRoot, port: 0 });
		expect(await memberNames(runtime)).toHaveLength(4);
		await runtime.close();
		runtime = undefined;
	});

	test("keeps a pre-restore copy of a legacy surety.sqlite before applying a restore", async () => {
		const dataDir = join(root, "legacy-pre-restore");
		const webRoot = join(root, "web");
		await mkdir(dataDir, { recursive: true });
		await writeFile(join(dataDir, "surety.sqlite"), "old database bytes");
		await writeFile(join(dataDir, "catalog.json"), '{"legacy":true}');
		const staging = join(dataDir, ".restore-staging");
		await mkdir(join(staging, "attachments"), { recursive: true });
		await writeFile(join(staging, "attachments", "note.txt"), "restored attachment");
		// Reuse a valid SQLite database as the staged payload.
		const probeDir = join(root, "probe");
		await mkdir(probeDir, { recursive: true });
		runtime = await startDesktopRuntime({ dataDir: probeDir, webRoot, port: 0 });
		await runtime.close();
		runtime = undefined;
		await writeFile(
			join(staging, "future.sqlite"),
			new Uint8Array(await Bun.file(join(probeDir, "future.sqlite")).arrayBuffer()),
		);
		await writeFile(join(staging, "catalog.json"), '{"restored":true}');
		await writeFile(join(staging, ".complete"), JSON.stringify({ version: "2.3.18" }));

		const applied = await applyPendingRestore(dataDir);
		expect(applied.applied).toBe(true);
		expect(applied.preRestoreDir).toBeTruthy();
		const preDir = applied.preRestoreDir as string;
		expect(await Bun.file(join(preDir, "surety.sqlite")).text()).toBe("old database bytes");
		expect(await Bun.file(join(dataDir, "future.sqlite")).exists()).toBe(true);
	});
});
