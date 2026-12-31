import { describe, expect, spyOn, test } from "bun:test";

import { APP_VERSION } from "@future/api/lib/version";

import type { Bindings } from "../src/lib/types";
import { handleLive } from "../src/routes/live";

function makeDb(first: () => Promise<unknown>): D1Database {
	return {
		prepare: () => ({ first }),
	} as unknown as D1Database;
}

const fakeAttachments = {} as R2Bucket;

describe("handleLive", () => {
	test("returns 200 with required headers, checks, and no success logs", async () => {
		const logSpy = spyOn(console, "log").mockImplementation(() => {});
		const infoSpy = spyOn(console, "info").mockImplementation(() => {});
		try {
			const res = await handleLive({
				DB: makeDb(async () => ({ ok: 1 })),
				ATTACHMENTS: fakeAttachments,
			});
			expect(res.status).toBe(200);
			expect(res.headers.get("content-type")).toBe("application/json; charset=utf-8");
			expect(res.headers.get("cache-control")).toBe("no-store");
			expect(res.headers.get("x-robots-tag")).toBe("noindex");
			expect(res.headers.get("x-content-type-options")).toBe("nosniff");
			expect(await res.json()).toMatchObject({
				status: "ok",
				version: APP_VERSION,
				component: "worker",
				database: { connected: true },
				checks: { db: "ok", attachments: "ok" },
			});
			expect(logSpy).not.toHaveBeenCalled();
			expect(infoSpy).not.toHaveBeenCalled();
		} finally {
			logSpy.mockRestore();
			infoSpy.mockRestore();
		}
	});

	test("returns 503 when DB or ATTACHMENTS binding is missing", async () => {
		const errSpy = spyOn(console, "error").mockImplementation(() => {});
		try {
			const res = await handleLive({} as Partial<Bindings>);
			expect(res.status).toBe(503);
			expect(await res.json()).toMatchObject({
				status: "down",
				database: { connected: false },
				checks: { db: "error", attachments: "error" },
			});
			expect(errSpy).toHaveBeenCalledWith("live_check_missing_binding", "DB");
			expect(errSpy).toHaveBeenCalledWith("live_check_missing_binding", "ATTACHMENTS");
		} finally {
			errSpy.mockRestore();
		}
	});

	test("returns 503 down without leaking raw error when D1 fails or returns unexpected row", async () => {
		const errSpy = spyOn(console, "error").mockImplementation(() => {});
		try {
			const res = await handleLive({
				DB: makeDb(async () => {
					throw new Error("secret d1 error");
				}),
				ATTACHMENTS: fakeAttachments,
			});
			expect(res.status).toBe(503);
			const body = await res.json();
			expect(body).toMatchObject({
				status: "down",
				database: { connected: false },
				checks: { db: "error", attachments: "ok" },
			});
			expect(JSON.stringify(body)).not.toContain("secret d1 error");
			expect(errSpy).toHaveBeenCalledWith("live_check_db_failed", "secret d1 error");

			const badRow = await handleLive({
				DB: makeDb(async () => ({ ok: 0 })),
				ATTACHMENTS: fakeAttachments,
			});
			expect(badRow.status).toBe(503);
			expect(errSpy).toHaveBeenCalledWith("live_check_db_failed", "unexpected_result");
		} finally {
			errSpy.mockRestore();
		}
	});

	test("returns 503 when D1 probe exceeds shared deadline", async () => {
		const errSpy = spyOn(console, "error").mockImplementation(() => {});
		try {
			const slow = await handleLive(
				{
					DB: makeDb(() => new Promise(() => {})),
					ATTACHMENTS: fakeAttachments,
				},
				20,
			);
			expect(slow.status).toBe(503);
			expect(errSpy).toHaveBeenCalledWith("live_check_db_failed", "live_timeout");

			const zero = await handleLive(
				{
					DB: makeDb(async () => ({ ok: 1 })),
					ATTACHMENTS: fakeAttachments,
				},
				0,
			);
			expect(zero.status).toBe(503);
		} finally {
			errSpy.mockRestore();
		}
	});
});
