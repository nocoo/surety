import { copyFile, stat } from "node:fs/promises";
import { join } from "node:path";

export const DATABASE_FILENAME = "future.sqlite";
export const LEGACY_DATABASE_FILENAME = "surety.sqlite";

async function exists(path: string): Promise<boolean> {
	return (await stat(path).catch(() => null)) !== null;
}

/**
 * Copies a pre-rename Surety database next to the Future one so upgrades keep
 * their existing household data. The legacy file is left untouched.
 */
export async function migrateLegacyDatabase(dataDir: string): Promise<boolean> {
	const target = join(dataDir, DATABASE_FILENAME);
	const legacy = join(dataDir, LEGACY_DATABASE_FILENAME);
	if (await exists(target)) return false;
	if (!(await exists(legacy))) return false;
	await copyFile(legacy, target);
	for (const suffix of ["-wal", "-shm"]) {
		const source = `${legacy}${suffix}`;
		if (await exists(source)) await copyFile(source, `${target}${suffix}`);
	}
	return true;
}
