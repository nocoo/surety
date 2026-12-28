import { describe, expect, it } from "bun:test";

import {
	DESKTOP_BACKUP_URL,
	type DesktopBackupInfo,
	fetchDesktopBackupInfo,
} from "../app/settings/components/desktop-backup-settings";

const INFO: DesktopBackupInfo = {
	desktop: true,
	version: "2.3.18",
	dataDir: "C:\\Users\\example\\AppData\\Local\\ai.hexly.surety\\data",
	databasePath: "C:\\Users\\example\\AppData\\Local\\ai.hexly.surety\\data\\surety.sqlite",
	attachmentsDir: "C:\\Users\\example\\AppData\\Local\\ai.hexly.surety\\data\\attachments",
	backupsDir: "C:\\Users\\example\\AppData\\Local\\ai.hexly.surety\\data\\backups",
	logsDir: "C:\\Users\\example\\AppData\\Local\\ai.hexly.surety\\data\\logs",
	backup: {
		automaticRetention: 7,
		manualRetention: 5,
		automaticSnapshots: ["surety-2026-12-28.sqlite", "surety-2026-12-27.sqlite"],
	},
};

describe("fetchDesktopBackupInfo", () => {
	it("requests /__local/info and normalizes the desktop payload", async () => {
		let requested = "";
		const info = await fetchDesktopBackupInfo(async (input) => {
			requested = input;
			return Response.json(INFO);
		});
		expect(requested).toBe("/__local/info");
		expect(info).toEqual(INFO);
	});

	it("rejects non-OK responses", async () => {
		await expect(
			fetchDesktopBackupInfo(async () => new Response("missing", { status: 404 })),
		).rejects.toThrow("HTTP 404");
	});

	it("rejects responses without the desktop marker", async () => {
		await expect(
			fetchDesktopBackupInfo(async () => Response.json({ ...INFO, desktop: false })),
		).rejects.toThrow("Invalid desktop info response");
	});

	it("filters invalid snapshot names and falls back missing retention values", async () => {
		const info = await fetchDesktopBackupInfo(async () =>
			Response.json({
				...INFO,
				backup: {
					automaticSnapshots: ["surety-2026-12-28.sqlite", 42, null],
				},
			}),
		);
		expect(info.backup.automaticRetention).toBe(7);
		expect(info.backup.manualRetention).toBe(5);
		expect(info.backup.automaticSnapshots).toEqual(["surety-2026-12-28.sqlite"]);
	});

	it("uses the same-origin backup download endpoint", () => {
		expect(DESKTOP_BACKUP_URL).toBe("/__local/backup");
	});
});
