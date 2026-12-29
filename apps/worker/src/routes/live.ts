import { APP_VERSION } from "@surety/api/lib/version";
import { Hono } from "hono";

import type { AppEnv, Bindings } from "../lib/types";

const LIVE_TIMEOUT_MS = 2_000;
const app = new Hono<AppEnv>();
const bootedAt = Date.now();

// Limits handler wait time against a shared deadline; does not cancel in-flight D1 queries.
async function withDeadline<T>(promise: Promise<T>, deadline: number): Promise<T> {
	const remaining = deadline - Date.now();
	if (remaining <= 0) throw new Error("live_timeout");
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			promise,
			new Promise<never>((_, reject) => {
				timer = setTimeout(() => reject(new Error("live_timeout")), remaining);
			}),
		]);
	} finally {
		if (timer !== undefined) clearTimeout(timer);
	}
}

export async function handleLive(
	env: Partial<Bindings>,
	timeoutMs = LIVE_TIMEOUT_MS,
): Promise<Response> {
	const timestamp = new Date().toISOString();
	const uptime = Math.round((Date.now() - bootedAt) / 1000);
	const deadline = Date.now() + timeoutMs;
	const checks: { db: "ok" | "error"; attachments: "ok" | "error" } = {
		db: "error",
		attachments: "error",
	};

	if (!env.DB) {
		console.error("live_check_missing_binding", "DB");
	} else {
		try {
			const row = await withDeadline(
				env.DB.prepare("SELECT 1 AS ok").first<{ ok?: number }>(),
				deadline,
			);
			if (row?.ok !== 1) throw new Error("unexpected_result");
			checks.db = "ok";
		} catch (err) {
			console.error("live_check_db_failed", err instanceof Error ? err.message : String(err));
		}
	}

	if (!env.ATTACHMENTS) {
		console.error("live_check_missing_binding", "ATTACHMENTS");
	} else {
		checks.attachments = "ok";
	}

	const healthy = checks.db === "ok" && checks.attachments === "ok";
	return new Response(
		JSON.stringify({
			status: healthy ? "ok" : "down",
			version: APP_VERSION,
			component: "worker",
			timestamp,
			uptime,
			database: { connected: checks.db === "ok" },
			checks,
		}),
		{
			status: healthy ? 200 : 503,
			headers: {
				"content-type": "application/json; charset=utf-8",
				"cache-control": "no-store",
				"x-content-type-options": "nosniff",
				"x-robots-tag": "noindex",
			},
		},
	);
}

app.get("/api/live", (c) => handleLive(c.env));

export default app;
