import { describe, expect, it } from "bun:test";

import {
	DESKTOP_BACKUP_URL,
	DESKTOP_RESTORE_URL,
	type DesktopBackupInfo,
	fetchDesktopBackupInfo,
	MAX_RESTORE_BYTES,
	uploadRestoreBackup,
	validateRestoreFile,
} from "../app/settings/components/desktop-backup-settings";

const INFO: DesktopBackupInfo = {
	desktop: true,
	version: "2.3.18",
	dataDir: "C:\\Users\\example\\AppData\\Local\\ai.hexly.future\\data",
	databasePath: "C:\\Users\\example\\AppData\\Local\\ai.hexly.future\\data\\future.sqlite",
	attachmentsDir: "C:\\Users\\example\\AppData\\Local\\ai.hexly.future\\data\\attachments",
	backupsDir: "C:\\Users\\example\\AppData\\Local\\ai.hexly.future\\data\\backups",
	logsDir: "C:\\Users\\example\\AppData\\Local\\ai.hexly.future\\data\\logs",
	backup: {
		automaticRetention: 7,
		manualRetention: 5,
		automaticSnapshots: ["future-2026-12-28.sqlite", "future-2026-12-27.sqlite"],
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
					automaticSnapshots: ["future-2026-12-28.sqlite", 42, null],
				},
			}),
		);
		expect(info.backup.automaticRetention).toBe(7);
		expect(info.backup.manualRetention).toBe(5);
		expect(info.backup.automaticSnapshots).toEqual(["future-2026-12-28.sqlite"]);
	});

	it("uses the same-origin backup download endpoint", () => {
		expect(DESKTOP_BACKUP_URL).toBe("/__local/backup");
	});
});

describe("validateRestoreFile", () => {
	const zipFile = (overrides: Partial<{ name: string; type: string; size: number }> = {}) => ({
		name: "Future-backup-20261228-120000.zip",
		type: "application/zip",
		size: 1024,
		...overrides,
	});

	it("accepts zip files by extension or content type", () => {
		expect(validateRestoreFile(zipFile())).toBeNull();
		expect(validateRestoreFile(zipFile({ type: "" }))).toBeNull();
		expect(
			validateRestoreFile(zipFile({ name: "backup.bin", type: "application/zip" })),
		).toBeNull();
	});

	it("rejects empty, oversized and non-zip files", () => {
		expect(validateRestoreFile(zipFile({ size: 0 }))).toContain("为空");
		expect(validateRestoreFile(zipFile({ size: MAX_RESTORE_BYTES + 1 }))).toContain("过大");
		expect(validateRestoreFile(zipFile({ name: "notes.txt", type: "text/plain" }))).toContain(
			".zip",
		);
	});
});

describe("uploadRestoreBackup", () => {
	const file = new File([new Uint8Array([0x50, 0x4b, 0x03, 0x04])], "backup.zip", {
		type: "application/zip",
	});

	it("POSTs the raw zip to /__local/restore with application/zip", async () => {
		let seenUrl = "";
		let seenInit: RequestInit | undefined;
		const result = await uploadRestoreBackup(file, async (url, init) => {
			seenUrl = url;
			seenInit = init;
			return Response.json({
				ok: true,
				restartRequired: true,
				exitCode: 42,
				message: "备份已验证，正在恢复...",
			});
		});
		expect(seenUrl).toBe(DESKTOP_RESTORE_URL);
		expect(seenInit?.method).toBe("POST");
		expect(seenInit?.headers).toEqual({ "content-type": "application/zip" });
		expect(seenInit?.body).toBe(file);
		expect(result.message).toBe("备份已验证，正在恢复...");
	});

	it("surfaces backend JSON errors and falls back to HTTP status", async () => {
		await expect(
			uploadRestoreBackup(file, async () =>
				Response.json({ error: "备份文件格式无效" }, { status: 400 }),
			),
		).rejects.toThrow("备份文件格式无效");
		await expect(
			uploadRestoreBackup(file, async () => new Response("boom", { status: 500 })),
		).rejects.toThrow("HTTP 500");
	});

	it("explains that older runtimes do not support restore", async () => {
		await expect(
			uploadRestoreBackup(file, async () => new Response("missing", { status: 404 })),
		).rejects.toThrow("当前版本不支持从备份恢复");
		await expect(
			uploadRestoreBackup(file, async () => new Response("method", { status: 405 })),
		).rejects.toThrow("当前版本不支持从备份恢复");
	});

	it("rejects malformed success responses", async () => {
		await expect(
			uploadRestoreBackup(file, async () => Response.json({ ok: false })),
		).rejects.toThrow("恢复响应无效");
		await expect(
			uploadRestoreBackup(file, async () => new Response("not json", { status: 200 })),
		).rejects.toThrow("恢复响应无效");
	});

	it("propagates network failures without pretending success", async () => {
		await expect(
			uploadRestoreBackup(file, async () => {
				throw new Error("Failed to fetch");
			}),
		).rejects.toThrow("Failed to fetch");
	});
});
