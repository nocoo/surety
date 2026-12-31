import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { cp, mkdir, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

export const RESTORE_EXIT_CODE = 42;
export const MAX_RESTORE_BYTES = 512 * 1024 * 1024;
export const MAX_RESTORE_ENTRIES = 5000;
export const MAX_RESTORE_UNCOMPRESSED_BYTES = 2 * 1024 * 1024 * 1024;
export const PRE_RESTORE_RETENTION = 2;

const STAGING_DIR = ".restore-staging";
const COMPLETE_MARKER = ".complete";
const REQUIRED_TABLES = ["members", "policies", "attachments", "settings"] as const;
const OLD_DATA_ITEMS = [
	"future.sqlite",
	"future.sqlite-wal",
	"future.sqlite-shm",
	"surety.sqlite",
	"surety.sqlite-wal",
	"surety.sqlite-shm",
	"attachments",
	"catalog.json",
] as const;
export const LEGACY_BACKUP_APP = "surety";
export const LEGACY_BACKUP_DATABASE = "surety.sqlite";
const PRE_RESTORE_DIR = /^pre-restore-(\d{8}-\d{6})(?:_\d+)?$/;

interface RestoreManifest {
	app: string;
	formatVersion: number;
	version: string;
	database: string;
	attachments: string;
}

export interface StagedRestore {
	version: string;
	attachments: number;
}

export interface AppliedRestore {
	applied: boolean;
	version?: string;
	preRestoreDir?: string;
}

async function exists(path: string): Promise<boolean> {
	return (await stat(path).catch(() => null)) !== null;
}

function pad(value: number): string {
	return String(value).padStart(2, "0");
}

function localTimestamp(date: Date): string {
	return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

function validateEntryName(name: string): void {
	if (!name || name.includes("\\") || name.includes("\0") || name.startsWith("/"))
		throw new Error(`备份包含非法条目路径: ${name}`);
	if (/^[A-Za-z]:/.test(name)) throw new Error(`备份包含非法条目路径: ${name}`);
	for (const segment of name.split("/")) {
		if (!segment || segment === "." || segment === ".." || /[ .]$/.test(segment))
			throw new Error(`备份包含非法条目路径: ${name}`);
	}
	if (
		name !== "manifest.json" &&
		name !== "future.sqlite" &&
		name !== "surety.sqlite" &&
		name !== "catalog.json" &&
		!name.startsWith("attachments/")
	)
		throw new Error(`备份包含未知条目: ${name}`);
}

function parseManifest(text: string): RestoreManifest {
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch {
		throw new Error("备份 manifest.json 不是有效 JSON");
	}
	if (!value || typeof value !== "object") throw new Error("备份 manifest.json 格式无效");
	const manifest = value as Partial<RestoreManifest>;
	const isFuture = manifest.app === "future" && manifest.database === "future.sqlite";
	const isLegacy = manifest.app === "surety" && manifest.database === "surety.sqlite";
	if (
		(!isFuture && !isLegacy) ||
		manifest.formatVersion !== 1 ||
		typeof manifest.version !== "string" ||
		!manifest.version ||
		manifest.attachments !== "attachments/"
	)
		throw new Error("备份 manifest.json 不受支持或字段不完整");
	return manifest as RestoreManifest;
}

async function verifySqlite(path: string): Promise<void> {
	let db: Database | undefined;
	try {
		db = new Database(path, { readonly: true });
		const rows = db.query("PRAGMA integrity_check").all() as Array<{
			integrity_check?: string;
		}>;
		if (rows.length !== 1 || rows[0]?.integrity_check !== "ok")
			throw new Error("SQLite 完整性检查未通过");
		const tables = new Set(
			(
				db.query("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{
					name: string;
				}>
			).map((row) => row.name),
		);
		for (const table of REQUIRED_TABLES) {
			if (!tables.has(table)) throw new Error(`备份数据库缺少数据表: ${table}`);
		}
	} catch (error) {
		if (error instanceof Error && /完整性|缺少数据表/.test(error.message)) throw error;
		throw new Error(
			`备份数据库无法读取: ${error instanceof Error ? error.message : String(error)}`,
			{ cause: error },
		);
	} finally {
		db?.close();
	}
}

/**
 * Validates an uploaded backup archive and prepares a complete restore staging
 * directory. Current data is not touched here; applyPendingRestore performs the
 * swap on the next runtime start.
 */
export async function stageRestore(dataDir: string, zipPath: string): Promise<StagedRestore> {
	const root = join(dataDir);
	const staging = join(root, STAGING_DIR);
	const pending = join(root, `.restore-staging-pending-${randomUUID()}`);
	try {
		let files: Map<string, File>;
		try {
			const archiveBytes = new Uint8Array(await Bun.file(zipPath).arrayBuffer());
			files = await new Bun.Archive(archiveBytes).files();
		} catch (error) {
			throw new Error(
				`无法读取备份压缩包: ${error instanceof Error ? error.message : String(error)}`,
				{ cause: error },
			);
		}
		if (files.size > MAX_RESTORE_ENTRIES) throw new Error("备份条目数量超过限制");
		let totalBytes = 0;
		for (const [name, file] of files) {
			validateEntryName(name);
			totalBytes += file.size;
			if (totalBytes > MAX_RESTORE_UNCOMPRESSED_BYTES) throw new Error("备份解压后体积超过限制");
		}

		const manifestFile = files.get("manifest.json");
		if (!manifestFile) throw new Error("备份缺少 manifest.json");
		const manifestText = await manifestFile.text();
		const manifest = parseManifest(manifestText);
		const databaseEntry = manifest.app === "surety" ? LEGACY_BACKUP_DATABASE : "future.sqlite";
		const sqliteFile = files.get(databaseEntry);
		if (!sqliteFile) throw new Error(`备份缺少 ${databaseEntry}`);

		await rm(staging, { recursive: true, force: true });
		await mkdir(pending, { recursive: true });
		await writeFile(join(pending, "manifest.json"), manifestText);
		await writeFile(join(pending, "future.sqlite"), new Uint8Array(await sqliteFile.arrayBuffer()));

		const catalogFile = files.get("catalog.json");
		if (catalogFile) {
			await writeFile(
				join(pending, "catalog.json"),
				new Uint8Array(await catalogFile.arrayBuffer()),
			);
		} else {
			await writeFile(
				join(pending, "catalog.json"),
				JSON.stringify({
					restored: true,
					restoredAt: new Date().toISOString(),
					version: manifest.version,
				}),
			);
		}

		let attachments = 0;
		for (const [name, file] of files) {
			if (!name.startsWith("attachments/")) continue;
			const target = join(pending, ...name.split("/"));
			await mkdir(dirname(target), { recursive: true });
			await writeFile(target, new Uint8Array(await file.arrayBuffer()));
			attachments++;
		}
		await mkdir(join(pending, "attachments"), { recursive: true });

		await verifySqlite(join(pending, "future.sqlite"));
		await writeFile(
			join(pending, COMPLETE_MARKER),
			JSON.stringify({
				version: manifest.version,
				attachments,
				createdAt: new Date().toISOString(),
			}),
		);
		await rename(pending, staging);
		return { version: manifest.version, attachments };
	} catch (error) {
		await rm(pending, { recursive: true, force: true }).catch(() => {});
		await rm(staging, { recursive: true, force: true }).catch(() => {});
		throw error;
	}
}

async function movePath(source: string, destination: string): Promise<void> {
	await mkdir(dirname(destination), { recursive: true });
	try {
		await rename(source, destination);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code !== "EXDEV" && code !== "EPERM" && code !== "ENOTEMPTY") throw error;
		await cp(source, destination, { recursive: true, errorOnExist: true, force: false });
		await rm(source, { recursive: true, force: true });
	}
}

export async function prunePreRestoreBackups(
	dataDir: string,
	keep = PRE_RESTORE_RETENTION,
): Promise<void> {
	const backupsDir = join(dataDir, "backups");
	const entries = await readdir(backupsDir, { withFileTypes: true }).catch(() => []);
	const names = entries
		.filter((entry) => entry.isDirectory() && PRE_RESTORE_DIR.test(entry.name))
		.map((entry) => entry.name)
		.sort()
		.reverse();
	for (const name of names.slice(keep))
		await rm(join(backupsDir, name), { recursive: true, force: true });
}

export async function applyPendingRestore(
	dataDir: string,
	now = new Date(),
): Promise<AppliedRestore> {
	const root = join(dataDir);
	const staging = join(root, STAGING_DIR);
	if (!(await exists(staging))) return { applied: false };
	if (!(await exists(join(staging, COMPLETE_MARKER)))) {
		console.error("[future-runtime] discarding incomplete restore staging");
		await rm(staging, { recursive: true, force: true });
		return { applied: false };
	}

	const backupsDir = join(root, "backups");
	await mkdir(backupsDir, { recursive: true });
	const baseName = `pre-restore-${localTimestamp(now)}`;
	let preName = baseName;
	for (let suffix = 2; await exists(join(backupsDir, preName)); suffix++)
		preName = `${baseName}_${suffix}`;
	const preDir = join(backupsDir, preName);
	await mkdir(preDir, { recursive: true });

	const movedOld: string[] = [];
	const placedNew: string[] = [];
	try {
		for (const name of OLD_DATA_ITEMS) {
			const source = join(root, name);
			if (!(await exists(source))) continue;
			await movePath(source, join(preDir, name));
			movedOld.push(name);
		}

		await cp(join(staging, "future.sqlite"), join(root, "future.sqlite"));
		placedNew.push("future.sqlite");
		await cp(join(staging, "attachments"), join(root, "attachments"), { recursive: true });
		placedNew.push("attachments");
		await cp(join(staging, "catalog.json"), join(root, "catalog.json"));
		placedNew.push("catalog.json");

		const complete = JSON.parse(await Bun.file(join(staging, COMPLETE_MARKER)).text()) as {
			version?: string;
		};
		await rm(staging, { recursive: true, force: true });
		await prunePreRestoreBackups(root);
		const applied: AppliedRestore = { applied: true, preRestoreDir: preDir };
		if (complete.version) applied.version = complete.version;
		return applied;
	} catch (error) {
		for (const name of placedNew)
			await rm(join(root, name), { recursive: true, force: true }).catch(() => {});
		for (const name of movedOld)
			await movePath(join(preDir, name), join(root, name)).catch(() => {});
		await rm(preDir, { recursive: true, force: true }).catch(() => {});
		throw new Error(
			`应用备份失败，已尝试恢复原数据: ${error instanceof Error ? error.message : String(error)}`,
			{ cause: error },
		);
	}
}
