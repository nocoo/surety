import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { type DesktopRuntime, startDesktopRuntime } from "../src/server";

const MEDIA = resolve(import.meta.dirname, "../../worker/local/media/family-protection.png");

let root: string;
let runtime: DesktopRuntime;
let sessionId: string;

async function start(): Promise<DesktopRuntime> {
	return startDesktopRuntime({
		dataDir: join(root, "data"),
		webRoot: join(root, "web"),
		port: 0,
	});
}

beforeAll(async () => {
	root = await mkdtemp(join(tmpdir(), "surety-desktop-test-"));
	const web = join(root, "web");
	await mkdir(join(web, "assets"), { recursive: true });
	await writeFile(join(web, "index.html"), '<!doctype html><div id="root"></div>');
	await writeFile(join(web, "assets", "app.js"), "console.log('surety');");
	runtime = await start();
});

afterAll(async () => {
	await runtime?.close();
	await rm(root, { recursive: true, force: true });
});

describe("desktop runtime gateway", () => {
	test("serves the built SPA with history fallback and static assets", async () => {
		const route = await fetch(`${runtime.url}/policies/1`);
		expect(route.status).toBe(200);
		expect(await route.text()).toContain('id="root"');
		expect(route.headers.get("cache-control")).toBe("no-store");

		const asset = await fetch(`${runtime.url}/assets/app.js`);
		expect(asset.status).toBe(200);
		expect(await asset.text()).toContain("surety");
		expect(asset.headers.get("cache-control")).toContain("immutable");

		const missing = await fetch(`${runtime.url}/assets/missing.js`);
		expect(missing.status).toBe(404);
	});

	test("exposes a locked local capability and starts only the demo session", async () => {
		const capability = await fetch(`${runtime.url}/__local/capability`).then((res) => res.json());
		expect(capability).toMatchObject({
			local: true,
			locked: true,
			initial: "demo",
			desktop: true,
		});
		expect((await fetch(`${runtime.url}/`)).headers.get("content-security-policy")).toContain(
			"default-src 'self'",
		);

		const denied = await fetch(`${runtime.url}/__local/start`, {
			method: "POST",
			headers: { origin: "http://evil.example" },
			body: "{}",
		});
		expect(denied.status).toBe(403);

		const response = await fetch(`${runtime.url}/__local/start`, {
			method: "POST",
			headers: { origin: runtime.url, "content-type": "application/json" },
			body: "{}",
		});
		expect(response.status).toBe(200);
		const session = (await response.json()) as { id: string; mode: string; locked: boolean };
		expect(session.mode).toBe("demo");
		expect(session.locked).toBe(true);
		expect((session as { desktop?: boolean }).desktop).toBe(true);
		sessionId = session.id;
	});

	test("serves the seeded demo catalog through the worker app", async () => {
		const members = await fetch(`${runtime.url}/__instance/${sessionId}/api/members`).then(
			(res) => res.json() as Promise<{ id: number; name: string }[]>,
		);
		expect(members).toHaveLength(4);

		const policies = await fetch(`${runtime.url}/__instance/${sessionId}/api/policies`).then(
			(res) => res.json() as Promise<{ id: number }[]>,
		);
		expect(policies).toHaveLength(10);

		const attachments = await fetch(
			`${runtime.url}/__instance/${sessionId}/api/policies/1/attachments`,
		).then((res) => res.json() as Promise<{ id: number; filename: string }[]>);
		expect(attachments).toHaveLength(2);

		const file = await fetch(
			`${runtime.url}/__instance/${sessionId}/api/policies/1/attachments/${attachments[0]?.id}/file`,
		);
		expect(file.status).toBe(200);
		expect(file.headers.get("content-type")).toBe("image/png");
		expect((await file.arrayBuffer()).byteLength).toBeGreaterThan(0);

		const live = await fetch(`${runtime.url}/api/live`);
		expect(live.status).toBe(200);

		const direct = await fetch(`${runtime.url}/api/members`);
		expect(direct.status).toBe(404);

		const expired = await fetch(
			`${runtime.url}/__instance/00000000-0000-0000-0000-000000000000/api/members`,
		);
		expect(expired.status).toBe(410);
	});

	test("resolves the synthetic author profile through the fixture boundary", async () => {
		const me = await fetch(`${runtime.url}/__instance/${sessionId}/api/me`).then(
			(res) => res.json() as Promise<{ name: string; authenticated: boolean }>,
		);
		expect(me.authenticated).toBe(true);
		expect(me.name).toBe("云杉示范家庭");
	});

	test("forwards same-origin writes and multipart attachment uploads", async () => {
		const crossed = await fetch(`${runtime.url}/__instance/${sessionId}/api/members`, {
			method: "POST",
			headers: { origin: "http://evil.example", "content-type": "application/json" },
			body: JSON.stringify({ name: "Bad", relation: "Child" }),
		});
		expect(crossed.status).toBe(403);

		const created = await fetch(`${runtime.url}/__instance/${sessionId}/api/members`, {
			method: "POST",
			headers: { origin: runtime.url, "content-type": "application/json" },
			body: JSON.stringify({
				name: "Desktop Test",
				relation: "Child",
				gender: "F",
				birthDate: "2020-01-01",
				hasSocialInsurance: false,
			}),
		});
		expect(created.status).toBe(201);
		expect(((await created.json()) as { id: number }).id).toBe(5);

		const form = new FormData();
		form.append(
			"file",
			new File([await Bun.file(MEDIA).arrayBuffer()], "family-protection.png", {
				type: "image/png",
			}),
		);
		const upload = await fetch(
			`${runtime.url}/__instance/${sessionId}/api/policies/1/attachments`,
			{
				method: "POST",
				headers: { origin: runtime.url },
				body: form,
			},
		);
		expect(upload.status).toBe(201);
		expect(((await upload.json()) as { size: number }).size).toBe(47935);

		const listed = await fetch(
			`${runtime.url}/__instance/${sessionId}/api/policies/1/attachments`,
		).then((res) => res.json() as Promise<unknown[]>);
		expect(listed).toHaveLength(3);
	});

	test("persists data and attachments across restarts without reseeding", async () => {
		await runtime.close();
		runtime = await start();
		const session = await fetch(`${runtime.url}/__local/start`, {
			method: "POST",
			headers: { origin: runtime.url, "content-type": "application/json" },
			body: "{}",
		}).then((res) => res.json() as Promise<{ id: string }>);
		sessionId = session.id;

		const members = await fetch(`${runtime.url}/__instance/${sessionId}/api/members`).then(
			(res) => res.json() as Promise<{ name: string }[]>,
		);
		expect(members).toHaveLength(5);
		expect(members.at(-1)?.name).toBe("Desktop Test");

		const attachments = await fetch(
			`${runtime.url}/__instance/${sessionId}/api/policies/1/attachments`,
		).then((res) => res.json() as Promise<unknown[]>);
		expect(attachments).toHaveLength(3);

		const file = await fetch(
			`${runtime.url}/__instance/${sessionId}/api/policies/1/attachments/${(attachments[2] as { id: number }).id}/file`,
		);
		expect(file.status).toBe(200);
		expect((await file.arrayBuffer()).byteLength).toBe(47935);
	});
});
