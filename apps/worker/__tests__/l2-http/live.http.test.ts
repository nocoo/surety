import { describe, expect, test } from "bun:test";

import packageJson from "../../../../package.json" with { type: "json" };
import { httpJson } from "./setup";

describe("L2-HTTP /api/live", () => {
	test("returns ok + version + connected D1 + required headers", async () => {
		const res = await httpJson<{
			status: string;
			version: string;
			database: { connected: boolean };
			checks: { db: string; attachments: string };
		}>("GET", "/api/live");
		expect(res.status).toBe(200);
		expect(res.headers.get("content-type")).toBe("application/json; charset=utf-8");
		expect(res.headers.get("cache-control")).toBe("no-store");
		expect(res.headers.get("x-robots-tag")).toBe("noindex");
		expect(res.headers.get("x-content-type-options")).toBe("nosniff");
		expect(res.body.status).toBe("ok");
		expect(res.body.version).toBe(packageJson.version);
		expect(res.body.database.connected).toBe(true);
		expect(res.body.checks).toEqual({ db: "ok", attachments: "ok" });
	});

	test("Cache-Control is no-store", async () => {
		const res = await httpJson("GET", "/api/live");
		expect(res.headers.get("cache-control")).toContain("no-store");
	});

	test("secureHeaders middleware is wired up (nosniff + SAMEORIGIN)", async () => {
		// Migrated from L1 (apps/worker/__tests__/secure-headers.test.ts) to keep
		// pre-commit fast: the L1 version paid a ~80ms cold `import app` to mount
		// a request through Hono. Here we exercise the real Worker via `cf dev`
		// dev, which is a stronger end-to-end check anyway.
		const res = await httpJson("GET", "/api/live");
		expect(res.headers.get("x-content-type-options")).toBe("nosniff");
		expect(res.headers.get("x-frame-options")).toBe("SAMEORIGIN");
	});
});
