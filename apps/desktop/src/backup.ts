import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { mkdir, readdir, rename, rm, stat } from "node:fs/promises";
import { join } from "node:path";

import { DESKTOP_VERSION } from "./version";

export const AUTOMATIC_RETENTION = 7;
export const MANUAL_RETENTION = 5;

const AUTOMATIC_SNAPSHOT = /^(future|surety)-(\d{4}-\d{2}-\d{2})\.sqlite$/;
const MANUAL_BACKUP = /^(?:Future|Surety)-backup-\d{8}-\d{6}(?:_\d+)?\.zip$/;

function pad(value: number): string {
	return String(value).padStart(2, "0");
}

function localDate(date: Date): string {
	return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function localTimestamp(date: Date): string {
	return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

function sqlString(value: string): string {
	return `'${value.replace(/'/g, "''")}'`;
}

async function exists(path: string): Promise<boolean> {
	return (await stat(path).catch(() => null)) !== null;
}

async function vacuumInto(db: Database, target: string): Promise<void> {
	await rm(target, { force: true });
	db.exec(`VACUUM INTO ${sqlString(target)}`);
}

async function listMatching(dir: string, pattern: RegExp): Promise<string[]> {
	const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
	return entries
		.filter((entry) => entry.isFile() && pattern.test(entry.name))
		.map((entry) => entry.name)
		.sort()
		.reverse();
}

export async function listAutomaticSnapshots(backupsDir: string): Promise<string[]> {
	return listMatching(backupsDir, AUTOMATIC_SNAPSHOT);
}

export async function pruneAutomaticSnapshots(
	backupsDir: string,
	keep = AUTOMATIC_RETENTION,
): Promise<void> {
	const snapshots = await listAutomaticSnapshots(backupsDir);
	for (const name of snapshots.slice(keep)) await rm(join(backupsDir, name), { force: true });
}

async function pruneManualBackups(backupsDir: string, keep = MANUAL_RETENTION): Promise<void> {
	const backups = await listMatching(backupsDir, MANUAL_BACKUP);
	for (const name of backups.slice(keep)) await rm(join(backupsDir, name), { force: true });
}

/**
 * Writes one SQLite snapshot per local calendar day and keeps the newest seven.
 * Returns the snapshot path, or null when today's snapshot already exists.
 */
export async function createAutomaticSnapshot(
	db: Database,
	dataDir: string,
	now = new Date(),
): Promise<string | null> {
	const backupsDir = join(dataDir, "backups");
	await mkdir(backupsDir, { recursive: true });
	const filename = `future-${localDate(now)}.sqlite`;
	const target = join(backupsDir, filename);
	if (await exists(target)) {
		await pruneAutomaticSnapshots(backupsDir);
		return null;
	}
	// A snapshot from the pre-rename app already covers this day.
	if (await exists(join(backupsDir, `surety-${localDate(now)}.sqlite`))) {
		await pruneAutomaticSnapshots(backupsDir);
		return null;
	}
	const temp = join(backupsDir, `.${filename}.${randomUUID()}.tmp`);
	try {
		await vacuumInto(db, temp);
		try {
			await rename(temp, target);
		} catch (error) {
			if (!(await exists(target))) throw error;
		}
		await pruneAutomaticSnapshots(backupsDir);
		return target;
	} finally {
		await rm(temp, { force: true }).catch(() => {});
	}
}

async function collectAttachmentEntries(
	attachmentsDir: string,
	relative = "",
	entries: Record<string, Uint8Array> = {},
): Promise<Record<string, Uint8Array>> {
	const dir = relative ? join(attachmentsDir, relative) : attachmentsDir;
	const children = await readdir(dir, { withFileTypes: true }).catch(() => []);
	for (const child of children) {
		const childRelative = relative ? `${relative}/${child.name}` : child.name;
		if (child.isDirectory()) {
			await collectAttachmentEntries(attachmentsDir, childRelative, entries);
		} else if (child.isFile()) {
			const bytes = await Bun.file(join(attachmentsDir, relative, child.name)).arrayBuffer();
			entries[`attachments/${childRelative}`] = new Uint8Array(bytes);
		}
	}
	return entries;
}

export interface FullBackup {
	filename: string;
	path: string;
	size: number;
}

/**
 * Creates a downloadable zip containing a consistent SQLite snapshot, all
 * attachments (including R2 metadata sidecars), and a manifest. Files are
 * written atomically; only the newest five manual backups are kept.
 */
export async function createFullBackup(
	db: Database,
	dataDir: string,
	now = new Date(),
): Promise<FullBackup> {
	const backupsDir = join(dataDir, "backups");
	await mkdir(backupsDir, { recursive: true });
	const stamp = localTimestamp(now);
	const base = `Future-backup-${stamp}`;
	let highestSuffix = 0;
	for (const name of await readdir(backupsDir).catch(() => [])) {
		if (!name.startsWith(base)) continue;
		const rest = name.slice(base.length);
		if (rest === ".zip") highestSuffix = Math.max(highestSuffix, 1);
		else {
			const match = /^_(\d+)\.zip$/.exec(rest);
			if (match) highestSuffix = Math.max(highestSuffix, Number(match[1]));
		}
	}
	const filename = highestSuffix === 0 ? `${base}.zip` : `${base}_${highestSuffix + 1}.zip`;
	const target = join(backupsDir, filename);
	const snapshot = join(backupsDir, `.snapshot-${randomUUID()}.sqlite`);
	const tempZip = join(backupsDir, `.${filename}.${randomUUID()}.tmp.zip`);
	try {
		await vacuumInto(db, snapshot);
		const attachments = await collectAttachmentEntries(join(dataDir, "attachments"));
		const files: Record<string, string | Uint8Array> = {
			"manifest.json": JSON.stringify(
				{
					app: "future",
					formatVersion: 1,
					version: DESKTOP_VERSION,
					createdAt: now.toISOString(),
					database: "future.sqlite",
					attachments: "attachments/",
				},
				null,
				2,
			),
			"future.sqlite": new Uint8Array(await Bun.file(snapshot).arrayBuffer()),
			...attachments,
		};
		const catalogPath = join(dataDir, "catalog.json");
		if (await exists(catalogPath))
			files["catalog.json"] = new Uint8Array(await Bun.file(catalogPath).arrayBuffer());
		await Bun.Archive.write(tempZip, files);
		await rename(tempZip, target);
		await pruneManualBackups(backupsDir);
		const info = await stat(target);
		return { filename, path: target, size: info.size };
	} finally {
		await rm(tempZip, { force: true }).catch(() => {});
		await rm(snapshot, { force: true }).catch(() => {});
	}
}
