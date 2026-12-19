#!/usr/bin/env bun
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";

const REPO_ROOT = resolve(import.meta.dir, "..");

console.log("🧪 Coverage gate via bun test (LCOV aggregate >= 90% lines/functions)\n");

const proc = spawnSync(
	"bun",
	[
		"test",
		"--coverage",
		"--coverage-reporter=text",
		"--coverage-reporter=lcov",
		"--coverage-dir=coverage",
	],
	{
		cwd: REPO_ROOT,
		stdio: "inherit",
	},
);

if (proc.status !== 0) {
	console.error("\n❌ Coverage gate failed");
	process.exit(proc.status ?? 1);
}

console.log("\n✅ Coverage run complete");
